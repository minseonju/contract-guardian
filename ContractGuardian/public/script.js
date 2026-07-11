// 프런트엔드 (바닐라 JS, 빌드 도구 없음).
// 탭 3개: 단일 조항 분석 · 계약서 전체 업로드(조항 분리 + 모순 검토) · 승인 이력(HITL).
// 서버가 판정과 검증을 전담하고, 프런트는 그 결과(판정·근거 카드·검증 상태·경고)를
// 렌더링하고 승인 절차를 강제하는 역할만 한다. 예: '위험'·'근거 미검증' 판정은
// 검토 코멘트를 작성해야 승인 버튼이 활성화되고(과신 방지 게이트),
// 위험 등급 승인은 팀장 최종 승인 대기 상태로 이력에 기록된다(2단계 승인).
const analyzeBtn = document.getElementById("cg-analyze");
const resultPanel = document.getElementById("cg-result-panel");

// ---- 탭 전환 ----
document.querySelectorAll(".cg-tab-btn").forEach((btn) => {
  btn.addEventListener("click", () => {
    document.querySelectorAll(".cg-tab-btn").forEach((b) => b.classList.remove("active"));
    document.querySelectorAll(".cg-tab-panel").forEach((p) => (p.style.display = "none"));
    btn.classList.add("active");
    document.getElementById(`cg-tab-${btn.dataset.tab}`).style.display = "block";
    if (btn.dataset.tab === "history") loadHistory();
  });
});

// 페이지 로드 시 실제 지식베이스 규모를 서버에서 가져와 하드코딩 없이 표시
(async () => {
  try {
    const res = await fetch("/api/status");
    const status = await res.json();
    const noteEl = document.getElementById("cg-kb-note");
    if (noteEl && status.knowledgeBaseSize) {
      noteEl.textContent = `근거 데이터 ${status.knowledgeBaseSize}건 기준`;
    }
    const batchNoteEl = document.getElementById("cg-batch-note");
    if (batchNoteEl && status.maxClausesPerUpload) {
      batchNoteEl.textContent = `조항을 "제N조" 패턴 등으로 자동 분리하여 순차적으로 일괄 분석합니다 (최대 ${status.maxClausesPerUpload}개).`;
    }
  } catch (err) {
    console.warn("상태 정보를 가져오지 못했습니다.", err);
  }
})();

// ---- 단일 조항 분석 ----
analyzeBtn.addEventListener("click", async () => {
  const clauseText = document.getElementById("cg-clause").value.trim();
  const contractType = document.getElementById("cg-type").value;
  if (!clauseText) return;

  analyzeBtn.disabled = true;
  analyzeBtn.textContent = "분석 중...";
  resultPanel.innerHTML = '<p class="cg-loading">RAG 검색 및 위험도 판단 중입니다...</p>';

  try {
    const res = await fetch("/api/analyze", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ clauseText, contractType }),
    });
    const data = await res.json();

    if (!res.ok) {
      resultPanel.innerHTML = `<p class="cg-empty">오류: ${data.error || "분석에 실패했습니다."}</p>`;
      return;
    }

    renderResult(
      resultPanel,
      data.result,
      data.references,
      data.lawApiResult,
      data.searchEngine,
      data.lawSelectionMethod,
      "main",
      clauseText,
      contractType,
      document.getElementById("cg-chat-panel"),
      data.piiWarning,
      data.governanceWarnings
    );
  } catch (err) {
    resultPanel.innerHTML = '<p class="cg-empty">네트워크 오류가 발생했습니다. 서버가 실행 중인지 확인해주세요.</p>';
    console.error(err);
  } finally {
    analyzeBtn.disabled = false;
    analyzeBtn.textContent = "조항 분석하기";
  }
});

// ---- ReAct 모드 분석 (도구호출 기반) ----
const analyzeReactBtn = document.getElementById("cg-analyze-react");
analyzeReactBtn.addEventListener("click", async () => {
  const clauseText = document.getElementById("cg-clause").value.trim();
  const contractType = document.getElementById("cg-type").value;
  if (!clauseText) return;

  analyzeReactBtn.disabled = true;
  analyzeReactBtn.textContent = "ReAct 추론 중...";
  resultPanel.innerHTML = '<p class="cg-loading">Claude가 스스로 추가 조사가 필요한지 판단하며 분석 중입니다...</p>';

  try {
    const res = await fetch("/api/analyze-react", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ clauseText, contractType }),
    });
    const data = await res.json();

    if (!res.ok) {
      resultPanel.innerHTML = `<p class="cg-empty">오류: ${data.error || "ReAct 분석에 실패했습니다."}</p>`;
      return;
    }

    renderReActResult(resultPanel, data.result, data.trace, data.steps);
  } catch (err) {
    resultPanel.innerHTML = '<p class="cg-empty">네트워크 오류가 발생했습니다. 서버가 실행 중인지 확인해주세요.</p>';
    console.error(err);
  } finally {
    analyzeReactBtn.disabled = false;
    analyzeReactBtn.textContent = "ReAct 모드로 분석 (실험)";
  }
});

function renderReActResult(container, parsed, trace, steps) {
  const risk = parsed.risk || "주의";
  const verdictMeta = {
    위험: { icon: "危", sub: "법무 담당자의 직접 검토 및 승인이 필요합니다" },
    주의: { icon: "注", sub: "간단한 확인 후 승인 가능합니다" },
    안전: { icon: "安", sub: "기준을 충족하여 별도 조치가 필요하지 않습니다" },
    판정불가: { icon: "留", sub: "지식베이스에 근거가 없어 AI 판정을 보류했습니다 — 직접 검토 필요" },
  };
  const meta = verdictMeta[risk] || verdictMeta["주의"];

  const traceHtml = trace
    .map((t) => {
      if (t.type === "action") {
        return `<div class="cg-react-step cg-react-action"><strong>도구 호출</strong> · ${escapeHtml(t.tool)}(${escapeHtml(JSON.stringify(t.input))})</div>`;
      }
      if (t.type === "observation") {
        return `<div class="cg-react-step cg-react-observation"><strong>관찰 결과</strong> · ${escapeHtml(truncate(t.result, 200))}</div>`;
      }
      return `<div class="cg-react-step cg-react-final"><strong>최종 답변 도출</strong> (총 ${steps}스텝)</div>`;
    })
    .join("");

  container.innerHTML = `
    <div class="cg-verdict risk-${risk}">
      <div class="cg-verdict-icon">${meta.icon}</div>
      <div class="cg-verdict-text">
        <div class="cg-verdict-label">${risk}</div>
        <div class="cg-verdict-sub">${meta.sub}</div>
      </div>
    </div>
    <div class="cg-section-label">판단 이유</div>
    <p class="cg-text">${escapeHtml(parsed.reason || "-")}</p>
    ${parsed.alternative ? `<div class="cg-section-label">대안 문구 제안</div><p class="cg-text">${escapeHtml(parsed.alternative)}</p>` : ""}
    <details class="cg-details" open>
      <summary>ReAct 사고 과정 (Thought → Action → Observation, 총 ${steps}스텝)</summary>
      <div class="cg-details-body">${traceHtml}</div>
    </details>
  `;
}


const batchBtn = document.getElementById("cg-batch-analyze");
const batchResults = document.getElementById("cg-batch-results");

batchBtn.addEventListener("click", async () => {
  const fileInput = document.getElementById("cg-file");
  const contractType = document.getElementById("cg-batch-type").value;
  const file = fileInput.files[0];
  if (!file) {
    batchResults.innerHTML = '<p class="cg-empty">먼저 계약서 파일을 선택해주세요.</p>';
    return;
  }

  batchBtn.disabled = true;
  batchBtn.textContent = "분석 중...";
  batchResults.innerHTML =
    '<p class="cg-loading">파일 파싱 → 조항 자동분리 → 조항별 분석 중입니다... (조항 수에 따라 다소 시간이 걸릴 수 있습니다)</p>';

  const formData = new FormData();
  formData.append("file", file);
  formData.append("contractType", contractType);

  try {
    const res = await fetch("/api/upload-analyze", { method: "POST", body: formData });
    let data;
    try {
      data = await res.json();
    } catch {
      batchResults.innerHTML = `<p class="cg-empty">오류: 서버 응답을 해석할 수 없습니다 (HTTP ${res.status}).</p>`;
      return;
    }

    if (!res.ok) {
      batchResults.innerHTML = `<p class="cg-empty">오류: ${data.error || "분석에 실패했습니다."}</p>`;
      return;
    }

    renderBatchResults(data, contractType);
  } catch (err) {
    batchResults.innerHTML = '<p class="cg-empty">네트워크 오류가 발생했습니다. 서버가 실행 중인지 확인해주세요.</p>';
    console.error(err);
  } finally {
    batchBtn.disabled = false;
    batchBtn.textContent = "전체 계약서 분석하기";
  }
});

function renderBatchResults(data, contractType) {
  const riskCounts = { 위험: 0, 주의: 0, 안전: 0, 오류: 0 };
  for (const c of data.clauses) {
    const risk = c.error ? "오류" : c.result?.risk || "오류";
    riskCounts[risk] = (riskCounts[risk] || 0) + 1;
  }

  const documentPiiHtml =
    data.piiWarning && data.piiWarning.length > 0
      ? `<div class="cg-pii-warning">업로드된 문서 전체에서 개인정보로 추정되는 패턴이 발견되었습니다: ${data.piiWarning
          .map((p) => `${escapeHtml(p.type)} ${p.count}건`)
          .join(", ")} — 각 조항 분석 시 자동으로 마스킹 처리됩니다.</div>`
      : "";

  const summaryHtml = `
    ${documentPiiHtml}
    <div class="cg-batch-summary">
      <span class="cg-batch-summary-chip">${escapeHtml(data.fileName)}</span>
      <span class="cg-batch-summary-chip">조항분리 방식: ${escapeHtml(data.splitMethod)}</span>
      <span class="cg-batch-summary-chip">발견 ${data.totalClausesFound}건 / 분석 ${data.analyzedCount}건${data.truncated ? ` (최대치 ${data.maxClauses}건 초과로 일부 생략됨)` : ""}</span>
      <span class="cg-batch-summary-chip">위험 ${riskCounts["위험"]} · 주의 ${riskCounts["주의"]} · 안전 ${riskCounts["안전"]}${riskCounts["오류"] ? ` · 오류 ${riskCounts["오류"]}` : ""}</span>
    </div>
    <button class="cg-btn cg-btn-secondary" id="cg-download-report" style="margin-bottom:16px;">검토 보고서 다운로드 (Word)</button>
    <button class="cg-btn cg-btn-secondary" id="cg-conflict-check" style="margin-bottom:16px;">전체 계약서 정합성 검토 (조항 간 모순 탐지)</button>
    <div id="cg-conflict-results"></div>
  `;

  const cardsHtml = data.clauses
    .map((c) => {
      const risk = c.error ? "오류" : c.result?.risk || "오류";
      const preview = truncate(c.clauseText.replace(/\s+/g, " ").trim(), 70);
      return `
        <div class="cg-clause-card">
          <div class="cg-clause-card-head" data-target="cg-batch-body-${c.index}">
            <span class="cg-clause-num">조항 ${c.index}</span>
            <span class="cg-clause-preview">${escapeHtml(preview)}</span>
            <span class="cg-clause-risk-badge risk-${risk}">${risk}</span>
          </div>
          <div class="cg-clause-card-body" id="cg-batch-body-${c.index}"></div>
        </div>
      `;
    })
    .join("");

  batchResults.innerHTML = summaryHtml + cardsHtml;

  document.getElementById("cg-conflict-check").addEventListener("click", async (e) => {
    const btn = e.target;
    const resultEl = document.getElementById("cg-conflict-results");
    btn.disabled = true;
    btn.textContent = "전체 조항 종합 검토 중...";
    resultEl.innerHTML = '<p class="cg-loading">조항 간 모순·충돌 여부를 확인하는 중입니다...</p>';
    try {
      const res = await fetch("/api/conflict-check", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ clauses: data.clauses }),
      });
      let result;
      try {
        result = await res.json();
      } catch {
        resultEl.innerHTML = `<p class="cg-empty">오류: 서버 응답을 해석할 수 없습니다 (HTTP ${res.status}).</p>`;
        return;
      }
      if (!res.ok) {
        resultEl.innerHTML = `<p class="cg-empty">오류: ${result.error || "종합분석에 실패했습니다."}</p>`;
        return;
      }
      if (!Array.isArray(result.conflicts)) {
        resultEl.innerHTML = '<p class="cg-empty">오류: 서버 응답 형식이 올바르지 않습니다.</p>';
        return;
      }
      if (result.conflicts.length === 0) {
        resultEl.innerHTML = '<p class="cg-note">조항 간 명확한 모순이나 충돌은 발견되지 않았습니다.</p>';
      } else {
        resultEl.innerHTML = `
          <div class="cg-conflict-box">
            <div class="cg-conflict-title">조항 간 모순 ${result.conflicts.length}건 발견</div>
            ${result.conflicts
              .map(
                (c) => `
              <div class="cg-conflict-item">
                <div class="cg-conflict-clauses">제${c.clauseIndexes.join("조 · 제")}조</div>
                <div class="cg-conflict-desc">${escapeHtml(c.description)}</div>
              </div>
            `
              )
              .join("")}
          </div>
        `;
      }
    } catch (err) {
      resultEl.innerHTML = '<p class="cg-empty">네트워크 오류가 발생했습니다.</p>';
      console.error(err);
    } finally {
      btn.disabled = false;
      btn.textContent = "전체 계약서 정합성 검토 (조항 간 모순 탐지)";
    }
  });

  document.getElementById("cg-download-report").addEventListener("click", async (e) => {
    const btn = e.target;
    btn.disabled = true;
    btn.textContent = "생성 중...";
    try {
      const res = await fetch("/api/generate-report", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ fileName: data.fileName, contractType, clauses: data.clauses }),
      });
      if (!res.ok) throw new Error("보고서 생성 실패");
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = "contract_review_report.docx";
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
    } catch (err) {
      alert("보고서 생성에 실패했습니다: " + err.message);
    } finally {
      btn.disabled = false;
      btn.textContent = "검토 보고서 다운로드 (Word)";
    }
  });

  // 각 카드의 상세 내용은 클릭해서 펼칠 때 렌더링 (아코디언)
  data.clauses.forEach((c) => {
    const bodyEl = document.getElementById(`cg-batch-body-${c.index}`);
    if (c.error) {
      bodyEl.innerHTML = `<p class="cg-empty">분석 실패: ${escapeHtml(c.error)}</p>`;
    } else {
      renderResult(
        bodyEl,
        c.result,
        c.references,
        c.lawApiResult,
        c.searchEngine,
        c.lawSelectionMethod,
        `b${c.index}`,
        c.clauseText,
        contractType,
        undefined,
        c.piiWarning,
        c.governanceWarnings
      );
    }
  });

  document.querySelectorAll(".cg-clause-card-head").forEach((head) => {
    head.addEventListener("click", () => {
      const target = document.getElementById(head.dataset.target);
      target.classList.toggle("open");
    });
  });
}

// ---- 결과 렌더링 (단일 분석 / 배치 아코디언 공용) ----
// container: 렌더링할 대상 DOM 엘리먼트
// suffix: 같은 페이지에 여러 인스턴스가 동시에 있을 때 내부 id 충돌 방지용 접미사
function renderResult(container, parsed, references, lawApiResult, searchEngine, lawSelectionMethod, suffix, clauseText, contractType, chatContainer, piiWarning, governanceWarnings) {
  const risk = parsed.risk || "주의";
  const primaryId = parsed.primaryBasisId;

  const adopted = references.filter((r) => r.id === primaryId);
  const others = references.filter((r) => r.id !== primaryId);

  function chipHtml(r, isAdopted) {
    const semanticPct = Math.round(r.score * 100);
    const finalPct = Math.round(r.finalScore * 100);
    const keywordTag =
      r.keywordHits > 0 ? `<span class="cg-bonus">키워드 +${r.keywordHits}건</span>` : "";
    const titleBonusHtml =
      r.titleHits > 0 ? `<span class="cg-bonus">제목 +${r.titleHits}건</span>` : "";
    const typeTag = r.typeMatch
      ? `<span class="cg-bonus">유형일치</span>`
      : `<span class="cg-typeflag">유형불일치</span>`;
    return `<span class="cg-chip ${isAdopted ? "cg-chip-adopted" : "cg-chip-candidate"}">
      [${r.source}] ${r.name}
      <span class="cg-score">유사도 ${semanticPct}%</span>
      ${keywordTag}
      ${titleBonusHtml}
      ${typeTag}
      <span class="cg-finalscore">최종 ${finalPct}%</span>
    </span>`;
  }

  const adoptedHtml = adopted.length
    ? adopted.map((r) => chipHtml(r, true)).join("") +
      (adopted.some((r) => !r.typeMatch)
        ? '<p class="cg-note" style="color:#8A2E1F;">채택된 근거 중 원래 이 계약유형 대상이 아닌 기준이 있습니다. 판단 이유에서 유추적용 근거를 확인하세요.</p>'
        : "")
    : '<p class="cg-note">AI가 채택 근거를 명시하지 않았습니다 (아래 후보 참고).</p>';

  const othersHtml = others.map((r) => chipHtml(r, false)).join("");

  const verdictMeta = {
    "위험": { icon: "危", sub: "법무 담당자의 직접 검토 및 승인이 필요합니다" },
    "주의": { icon: "注", sub: "간단한 확인 후 승인 가능합니다" },
    "안전": { icon: "安", sub: "기준을 충족하여 별도 조치가 필요하지 않습니다" },
    "판정불가": { icon: "留", sub: "지식베이스에 근거가 없어 AI 판정을 보류했습니다 — 직접 검토 필요" },
  };
  let meta = verdictMeta[risk] || verdictMeta["주의"];
  // 인식 축(판정 신뢰도)을 배지까지 끌어올린다: 인용이 원문으로 검증되지 않은 판정은
  // 등급이 같아도 "간단한 확인" 대상이 아니다 — 부제를 미검증 안내로 교체해
  // 검토자가 실체적 주의(가벼운 문제)로 오독하지 않게 한다.
  const unverified = parsed.citationVerified === false;
  if (unverified) {
    meta = {
      ...meta,
      sub: risk === "위험"
        ? "인용 근거가 원문으로 검증되지 않았습니다 — 근거 실재 여부까지 직접 확인 필요"
        : "인용 근거가 원문으로 검증되지 않았습니다 — 간단 확인이 아닌 실질 검토가 필요합니다",
    };
  }
  const unverifiedTag = unverified ? ' <span class="cg-typeflag">근거 미검증</span>' : "";

  const piiWarningHtml =
    piiWarning && piiWarning.length > 0
      ? `<div class="cg-pii-warning">개인정보로 추정되는 패턴이 발견되어 마스킹 후 분석했습니다: ${piiWarning
          .map((p) => `${escapeHtml(p.type)} ${p.count}건`)
          .join(", ")}</div>`
      : "";

  const governanceHtml =
    governanceWarnings && governanceWarnings.length > 0
      ? `<div class="cg-pii-warning" style="background:#FDF3E7;border-color:#E0B36A;">판단 근거(사내기준)의 거버넌스 경고: ${governanceWarnings
          .map((w) => escapeHtml(w))
          .join(" · ")} — 근거 자체의 신뢰 수준을 확인하세요.</div>`
      : "";

  let html = `
    ${piiWarningHtml}
    ${governanceHtml}
    <div class="cg-verdict risk-${risk}">
      <div class="cg-verdict-icon">${meta.icon}</div>
      <div class="cg-verdict-text">
        <div class="cg-verdict-label">${risk}${unverifiedTag}</div>
        <div class="cg-verdict-sub">${meta.sub}</div>
      </div>
    </div>
    <div class="cg-section-label">판단 이유</div>
    <p class="cg-text">${escapeHtml(parsed.reason || "-")}</p>
  `;

  // ---- 근거 상세 (기본 접힘) ----
  let evidenceBody = `
    <div class="cg-section-label">채택된 근거 (이 판단에 실제로 사용됨)</div>
    <div>${adoptedHtml}</div>
    <div class="cg-section-label cg-section-label-muted">검토했으나 미채택 (하이브리드 검색 상위 후보)</div>
    <div>${othersHtml}</div>
    <p class="cg-note">최종 점수 = 하이브리드 유사도(신경망 0.5 + TF-IDF 0.5) + 키워드 일치 가점(건당 12%p) + 조문 제목 일치 가점(건당 6%p) + 계약유형 일치 가점(8%p). 정렬은 최종 점수 기준.</p>
    <p class="cg-text" style="margin-top:6px;">${escapeHtml(parsed.basis || "-")}</p>
  `;

  if (lawApiResult && !lawApiResult.skipped) {
    const methodLabel =
      lawSelectionMethod === "llm-selected"
        ? "AI가 이 조항을 판단할 때 실제로 근거로 삼았다고 밝힌 자료입니다"
        : lawSelectionMethod === "keyword-fallback"
        ? "AI가 판단 이유에서 직접 언급하진 않았지만, 조항과 단어가 가장 많이 겹쳐서 시스템이 대신 찾아온 자료입니다"
        : "";

    let bodyHtml = "";

    if (lawApiResult.type === "법령") {
      const articles = lawApiResult.relevantArticles || [];
      bodyHtml = articles.length
        ? articles
            .map((a, idx) => {
              const fullText = escapeHtml(a.text);
              const isLong = a.text.length > 280;
              const shortText = escapeHtml(truncate(a.text, 280));
              const cardId = `cg-article-${suffix}-${idx}`;
              return `
        <div class="cg-article">
          <div class="cg-article-head">제${escapeHtml(String(a.number))}조${a.title ? ` (${escapeHtml(a.title)})` : ""}</div>
          <div class="cg-article-body" id="${cardId}" data-full="${fullText.replace(/"/g, "&quot;")}" data-short="${shortText.replace(/"/g, "&quot;")}" data-expanded="false">${shortText}</div>
          ${isLong ? `<button class="cg-article-toggle" data-target="${cardId}">더보기</button>` : ""}
        </div>`;
            })
            .join("")
        : '<p class="cg-note">본문에서 관련 조문을 자동으로 찾지 못했습니다. 아래 링크에서 전체 원문을 확인하세요.</p>';
    } else if (lawApiResult.type === "해석례") {
      const eb = lawApiResult.expcBody;
      if (eb && (eb.question || eb.answer)) {
        const combined = [eb.question ? `[질의요지] ${eb.question}` : "", eb.answer ? `[회답] ${eb.answer}` : ""].filter(Boolean).join(" ");
        const isLong = combined.length > 280;
        const fullText = escapeHtml(combined);
        const shortText = escapeHtml(truncate(combined, 280));
        const cardId = `cg-article-${suffix}-expc`;
        bodyHtml = `
        <div class="cg-article">
          <div class="cg-article-head">법령해석 ${eb.replyOrg ? `· ${escapeHtml(eb.replyOrg)}` : ""}${eb.replyDate ? ` (${escapeHtml(String(eb.replyDate))} 회신)` : ""}</div>
          <div class="cg-article-body" id="${cardId}" data-full="${fullText.replace(/"/g, "&quot;")}" data-short="${shortText.replace(/"/g, "&quot;")}" data-expanded="false">${shortText}</div>
          ${isLong ? `<button class="cg-article-toggle" data-target="${cardId}">더보기</button>` : ""}
        </div>`;
      } else {
        bodyHtml = '<p class="cg-note">본문(질의요지·회답)을 자동으로 찾지 못했습니다. 아래 링크에서 전문을 확인하세요.</p>';
      }
    } else if (lawApiResult.type === "판례") {
      const cb = lawApiResult.caseBody;
      if (cb && cb.headnote) {
        const isLong = cb.headnote.length > 280;
        const fullText = escapeHtml(cb.headnote);
        const shortText = escapeHtml(truncate(cb.headnote, 280));
        const cardId = `cg-article-${suffix}-headnote`;
        bodyHtml = `
        <div class="cg-article">
          <div class="cg-article-head">판시사항 ${cb.courtName ? `· ${escapeHtml(cb.courtName)}` : ""}${cb.date ? ` (${escapeHtml(cb.date)})` : ""}</div>
          <div class="cg-article-body" id="${cardId}" data-full="${fullText.replace(/"/g, "&quot;")}" data-short="${shortText.replace(/"/g, "&quot;")}" data-expanded="false">${shortText}</div>
          ${isLong ? `<button class="cg-article-toggle" data-target="${cardId}">더보기</button>` : ""}
        </div>`;
        if (cb.referencedStatutes) {
          bodyHtml += `<p class="cg-note">참조조문 · ${escapeHtml(cb.referencedStatutes)}</p>`;
        }
      } else {
        bodyHtml = '<p class="cg-note">본문(판시사항)을 자동으로 찾지 못했습니다. 아래 링크에서 전체 판결문을 확인하세요.</p>';
      }
    }

    evidenceBody += `
      <div class="cg-section-label">${lawApiResult.fromLocalIndex ? "공식 원문 근거 — 국가법령정보센터 사전 인덱싱" : "국가법령정보센터 실시간 조회"} (${escapeHtml(lawApiResult.type)})</div>
      <p class="cg-text">${escapeHtml(lawApiResult.name)}${lawApiResult.detailLink ? ` — <a href="${lawApiResult.detailLink}" target="_blank" rel="noopener">전체 원문 보기</a>` : ""}</p>
      ${methodLabel ? `<p class="cg-note">${escapeHtml(methodLabel)}</p>` : ""}
      ${bodyHtml}
    `;
  } else if (lawApiResult && lawApiResult.skipped) {
    const prefix = lawSelectionMethod === "guardrail-blocked" ? "[가드레일 작동] " : "";
    evidenceBody += `<p class="cg-note">${prefix}국가법령정보센터 조회 생략됨 (${escapeHtml(lawApiResult.reason)})</p>`;
  }

  html += `
    <details class="cg-details">
      <summary>근거 상세 보기 (검색 점수 · 법령/판례 조회)</summary>
      <div class="cg-details-body">${evidenceBody}</div>
    </details>
  `;

  if (parsed.alternative) {
    html += `<div class="cg-section-label">대안 문구 제안</div><p class="cg-text">${escapeHtml(parsed.alternative)}</p>`;
  }

  const escalationId = `cg-escalation-${suffix}`;
  const escalationBtnId = `cg-escalation-btn-${suffix}`;

  if (risk === "위험") {
    html += `
      <details class="cg-details">
        <summary>에스컬레이션 (법무팀장 보고)</summary>
        <div class="cg-details-body">
          <button class="cg-btn cg-btn-secondary" id="${escalationBtnId}">법무팀장 보고 이메일 초안 생성</button>
          <div id="${escalationId}"></div>
        </div>
      </details>
    `;
  }

  // 채팅은 별도 컨테이너(chatContainer)가 주어지면 그쪽으로 분리 렌더링하고(단일 조항 분석 화면),
  // 없으면 기존처럼 아코디언 안에 인라인으로 표시한다 (배치 분석 카드 안).
  const chatInlineId = `cg-chat-inline-${suffix}`;
  if (!chatContainer) {
    html += `
      <details class="cg-details">
        <summary>이 판단에 대해 더 물어보기</summary>
        <div class="cg-details-body" id="${chatInlineId}"></div>
      </details>
    `;
  }

  const commentId = `cg-comment-${suffix}`;
  const approveId = `cg-approve-${suffix}`;
  const rejectId = `cg-reject-${suffix}`;
  const confirmId = `cg-confirm-${suffix}`;

  html += `
    <div class="cg-hitl">
      <div class="cg-section-label">법무 담당자 검토 (Human-in-the-loop)</div>

      <textarea id="${commentId}" class="cg-comment-box" placeholder="${risk === "위험" ? "위험 등급은 승인 전 코멘트 작성이 필수입니다." : unverified ? "근거 미검증 판정은 승인 전 확인 코멘트 작성이 필수입니다." : "검토 코멘트를 남겨주세요 (선택)"}"></textarea>
      <div class="cg-actions">
        <button class="approve" id="${approveId}" ${risk === "위험" || unverified ? "disabled" : ""}>승인</button>
        <button id="${rejectId}">반려 / 수정 요청</button>
      </div>
      <div id="${confirmId}"></div>
    </div>
  `;

  container.innerHTML = html;

  // ---- 후속 질문 채팅 ----
  // chatContainer가 주어지면 그 외부 박스에, 아니면 방금 만든 인라인 아코디언 안에 마운트한다.
  const chatTarget = chatContainer || document.getElementById(chatInlineId);
  mountFollowupChat(chatTarget, { clauseText, contractType, parsed, suffix, showTitle: Boolean(chatContainer) });

  const escalationBtn = document.getElementById(escalationBtnId);
  if (escalationBtn) {
    escalationBtn.addEventListener("click", () => {
      const { subject, body } = buildEscalationEmail({ parsed, clauseText, contractType });
      const escalationEl = document.getElementById(escalationId);
      escalationEl.innerHTML = `
        <div class="cg-escalation-box">
          <label class="cg-label">제목</label>
          <input type="text" class="cg-escalation-subject" value="${escapeHtml(subject)}" readonly />
          <label class="cg-label">본문</label>
          <textarea class="cg-escalation-body" readonly>${escapeHtml(body)}</textarea>
          <button class="cg-btn cg-btn-secondary cg-escalation-copy">클립보드에 복사</button>
          <span class="cg-escalation-copied" style="display:none;">복사됨</span>
        </div>
      `;
      const copyBtn = escalationEl.querySelector(".cg-escalation-copy");
      copyBtn.addEventListener("click", async () => {
        try {
          await navigator.clipboard.writeText(`제목: ${subject}\n\n${body}`);
          const copiedLabel = escalationEl.querySelector(".cg-escalation-copied");
          copiedLabel.style.display = "inline";
          setTimeout(() => (copiedLabel.style.display = "none"), 2000);
        } catch (err) {
          console.warn("클립보드 복사 실패:", err);
        }
      });
    });
  }

  container.querySelectorAll(".cg-article-toggle").forEach((btn) => {
    btn.addEventListener("click", () => {
      const target = document.getElementById(btn.dataset.target);
      const expanded = target.dataset.expanded === "true";
      if (expanded) {
        target.innerHTML = target.dataset.short;
        target.dataset.expanded = "false";
        btn.textContent = "더보기";
      } else {
        target.innerHTML = target.dataset.full;
        target.dataset.expanded = "true";
        btn.textContent = "접기";
      }
    });
  });

  const commentBox = document.getElementById(commentId);
  const approveBtn = document.getElementById(approveId);

  if (risk === "위험" || unverified) {
    commentBox.addEventListener("input", () => {
      approveBtn.disabled = commentBox.value.trim().length === 0;
    });
  }

  approveBtn.addEventListener("click", () => {
    const confirmMsg =
      risk === "위험"
        ? '<p class="cg-confirm">담당자 승인 처리되었습니다. <strong>위험 등급이라 팀장 최종 승인이 추가로 필요합니다</strong> (승인 이력 탭에서 처리).</p>'
        : '<p class="cg-confirm">승인 처리되었습니다. 계약 확정 프로세스로 전달됩니다.</p>';
    document.getElementById(confirmId).innerHTML = confirmMsg;
    recordHistory({
      contractType,
      clauseText,
      risk,
      primaryBasisId: primaryId,
      action: "approved",
      comment: commentBox.value.trim(),
    });
  });

  document.getElementById(rejectId).addEventListener("click", () => {
    document.getElementById(confirmId).innerHTML =
      '<p class="cg-confirm" style="color:#8A2E1F;">반려되었습니다. 대안 문구를 반영해 사업부서에 회신합니다.</p>';
    recordHistory({
      contractType,
      clauseText,
      risk,
      primaryBasisId: primaryId,
      action: "rejected",
      comment: commentBox.value.trim(),
    });
  });
}

// 에스컬레이션 이메일 초안 생성 (API 호출 없이 템플릿으로 즉시 생성, 완전 무료)
function buildEscalationEmail({ parsed, clauseText, contractType }) {
  const today = new Date().toLocaleDateString("ko-KR");
  const subject = `[위험 조항 보고] ${contractType || "계약서"} 검토 중 위험 조항 발견 (${today})`;
  const body =
    `법무팀장님,\n\n` +
    `Contract Guardian을 통한 계약서 검토 중 아래 조항이 "위험" 등급으로 판정되어 보고드립니다.\n\n` +
    `- 계약 유형: ${contractType || "미지정"}\n` +
    `- 검토 일자: ${today}\n\n` +
    `[검토 대상 조항]\n${clauseText}\n\n` +
    `[AI 판단 이유]\n${parsed.reason || "-"}\n\n` +
    (parsed.alternative ? `[제안된 대안 문구]\n${parsed.alternative}\n\n` : "") +
    `해당 조항은 담당자 승인만으로는 처리가 보류된 상태이며, 팀장님의 검토 및 최종 의사결정이 필요합니다.\n` +
    `첨부된 시스템 화면(또는 링크)에서 상세 근거와 참조 법령/판례를 확인하실 수 있습니다.\n\n` +
    `감사합니다.`;
  return { subject, body };
}

// 후속 질문 채팅 UI를 지정된 엘리먼트에 마운트한다.
// 단일 조항 분석에서는 별도 3번째 박스(chatPanel)에, 배치 분석 카드에서는 아코디언 안에 마운트된다.
function mountFollowupChat(targetEl, { clauseText, contractType, parsed, suffix, showTitle = true }) {
  const chatHistory = [];

  targetEl.innerHTML = `
    ${showTitle ? '<div class="cg-chat-title">이 판단에 대해 더 물어보기</div>' : ""}
    <div class="cg-chat-log" id="cg-chat-log-${suffix}"></div>
    <div class="cg-chat-input-row">
      <input type="text" class="cg-chat-input" id="cg-chat-input-${suffix}" placeholder="예: 왜 이렇게 판단했어? / 다른 대안 문구 줘" />
      <button class="cg-btn cg-btn-secondary" id="cg-chat-send-${suffix}">질문하기</button>
    </div>
  `;

  const chatLogEl = targetEl.querySelector(`#cg-chat-log-${suffix}`);
  const chatInputEl = targetEl.querySelector(`#cg-chat-input-${suffix}`);
  const chatSendBtn = targetEl.querySelector(`#cg-chat-send-${suffix}`);

  function appendChatMessage(role, text) {
    const bubble = document.createElement("div");
    bubble.className = `cg-chat-bubble cg-chat-${role}`;
    bubble.textContent = text;
    chatLogEl.appendChild(bubble);
    chatLogEl.scrollTop = chatLogEl.scrollHeight;
  }

  async function sendFollowupQuestion() {
    const question = chatInputEl.value.trim();
    if (!question) return;

    appendChatMessage("user", question);
    chatInputEl.value = "";
    chatSendBtn.disabled = true;
    const loadingBubble = document.createElement("div");
    loadingBubble.className = "cg-chat-bubble cg-chat-assistant cg-chat-loading-bubble";
    loadingBubble.textContent = "생각 중...";
    chatLogEl.appendChild(loadingBubble);
    chatLogEl.scrollTop = chatLogEl.scrollHeight;

    try {
      const res = await fetch("/api/followup", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          clauseText,
          contractType,
          previousResult: parsed,
          question,
          history: chatHistory,
        }),
      });
      const data = await res.json();
      loadingBubble.remove();

      if (!res.ok) {
        appendChatMessage("assistant", `오류: ${data.error || "답변을 가져오지 못했습니다."}`);
        return;
      }
      appendChatMessage("assistant", data.answer);
      chatHistory.push({ role: "user", content: question });
      chatHistory.push({ role: "assistant", content: data.answer });
    } catch (err) {
      loadingBubble.remove();
      appendChatMessage("assistant", "네트워크 오류가 발생했습니다.");
      console.error(err);
    } finally {
      chatSendBtn.disabled = false;
    }
  }

  chatSendBtn.addEventListener("click", sendFollowupQuestion);
  chatInputEl.addEventListener("keydown", (e) => {
    // 한글 등 IME 조합 중에 발생하는 Enter(조합 확정용)는 무시하고,
    // 조합이 끝난 후 실제 Enter 입력에서만 전송한다 (중복 전송 방지).
    if (e.key === "Enter" && !e.isComposing && e.keyCode !== 229) {
      e.preventDefault();
      sendFollowupQuestion();
    }
  });
}

function truncate(str, maxLen) {
  if (!str) return "";
  return str.length > maxLen ? str.slice(0, maxLen) + "…" : str;
}

function escapeHtml(str) {
  const div = document.createElement("div");
  div.textContent = str;
  return div.innerHTML;
}

function formatDateTime(isoString) {
  const d = new Date(isoString);
  if (isNaN(d)) return "";
  return `${d.getMonth() + 1}/${d.getDate()} ${d.getHours()}:${String(d.getMinutes()).padStart(2, "0")}`;
}

// ---- 승인 이력 조회 ----
document.getElementById("cg-history-refresh").addEventListener("click", loadHistory);

async function loadHistory() {
  const listEl = document.getElementById("cg-history-list");
  const statsEl = document.getElementById("cg-history-stats");
  const backendNoteEl = document.getElementById("cg-history-backend-note");
  listEl.innerHTML = '<p class="cg-loading">이력을 불러오는 중입니다...</p>';

  try {
    const res = await fetch("/api/history?limit=100");
    const data = await res.json();

    backendNoteEl.textContent = `저장소: ${data.backend === "sqlite" ? "SQLite" : "JSON 파일 (SQLite 로드 실패로 자동 폴백)"}`;

    const approvedCount = data.stats.breakdown
      .filter((b) => b.action === "approved")
      .reduce((s, b) => s + b.cnt, 0);
    const rejectedCount = data.stats.breakdown
      .filter((b) => b.action === "rejected")
      .reduce((s, b) => s + b.cnt, 0);
    const pendingCount = data.records.filter((r) => r.status === "pending_supervisor").length;

    statsEl.innerHTML = `
      <div class="cg-batch-summary">
        <span class="cg-batch-summary-chip">총 ${data.stats.total}건</span>
        <span class="cg-batch-summary-chip">승인 ${approvedCount}건</span>
        <span class="cg-batch-summary-chip">반려 ${rejectedCount}건</span>
        ${pendingCount > 0 ? `<span class="cg-batch-summary-chip" style="color:#8A2E1F;">팀장 승인 대기 ${pendingCount}건</span>` : ""}
      </div>
    `;

    if (data.records.length === 0) {
      listEl.innerHTML = '<p class="cg-empty">아직 승인/반려 이력이 없습니다. 조항을 분석하고 승인 또는 반려를 눌러보세요.</p>';
      return;
    }

    const headHtml = `
      <div class="cg-history-row cg-history-row-head">
        <span>일시</span><span>계약유형</span><span>위험도</span><span>조항</span><span>상태</span>
      </div>
    `;
    const statusMeta = {
      approved: { label: "승인 완료", cls: "approved" },
      rejected: { label: "반려", cls: "rejected" },
      pending_supervisor: { label: "팀장 승인 대기", cls: "pending" },
      supervisor_approved: { label: "팀장 최종승인", cls: "approved" },
    };
    const rowsHtml = data.records
      .map((r) => {
        const date = new Date(r.timestamp);
        const dateStr = `${date.getMonth() + 1}/${date.getDate()} ${date.getHours()}:${String(date.getMinutes()).padStart(2, "0")}`;
        const meta = statusMeta[r.status] || statusMeta.approved;
        const supervisorBtn =
          r.status === "pending_supervisor"
            ? `<button class="cg-supervisor-approve-btn" data-id="${r.id}">팀장 승인하기</button>`
            : "";
        // 상세 영역: 조항 전문 + 담당자 코멘트 + (있으면) 팀장 코멘트. 행 클릭으로 토글.
        const supervisorDetail = r.supervisorComment
          ? `
            <div class="cg-history-detail-label">팀장 코멘트${r.supervisorTimestamp ? ` (${formatDateTime(r.supervisorTimestamp)})` : ""}</div>
            <div class="cg-history-detail-text">${escapeHtml(r.supervisorComment)}</div>`
          : "";
        const basisDetail = r.primaryBasisId
          ? `<div class="cg-history-detail-basis">채택 근거: ${escapeHtml(r.primaryBasisId)}</div>`
          : "";
        return `
          <div class="cg-history-item">
            <div class="cg-history-row cg-history-row-toggle" data-detail-id="cg-hd-${r.id}">
              <span>${dateStr}</span>
              <span>${escapeHtml(r.contractType || "-")}</span>
              <span>${escapeHtml(r.risk || "-")}</span>
              <span class="cg-history-clause">${escapeHtml(truncate(r.clauseText, 40))}</span>
              <span>
                <span class="cg-history-action ${meta.cls}">${meta.label}</span>
                ${supervisorBtn}
              </span>
            </div>
            <div class="cg-history-detail" id="cg-hd-${r.id}" hidden>
              <div class="cg-history-detail-label">조항 전문</div>
              <div class="cg-history-detail-text cg-history-detail-clause">${escapeHtml(r.clauseText || "")}</div>
              <div class="cg-history-detail-label">담당자 코멘트</div>
              <div class="cg-history-detail-text">${r.comment ? escapeHtml(r.comment) : '<span class="cg-history-detail-none">작성된 코멘트가 없습니다.</span>'}</div>
              ${supervisorDetail}
              ${basisDetail}
            </div>
          </div>
        `;
      })
      .join("");

    listEl.innerHTML = headHtml + rowsHtml;

    listEl.querySelectorAll(".cg-history-row-toggle").forEach((row) => {
      row.addEventListener("click", () => {
        const detail = document.getElementById(row.dataset.detailId);
        if (detail) detail.hidden = !detail.hidden;
        row.classList.toggle("open", detail && !detail.hidden);
      });
    });

    listEl.querySelectorAll(".cg-supervisor-approve-btn").forEach((btn) => {
      btn.addEventListener("click", (e) => {
        e.stopPropagation(); // 행 토글과 분리
        openSupervisorModal(btn.dataset.id);
      });
    });
  } catch (err) {
    listEl.innerHTML = '<p class="cg-empty">이력을 불러오지 못했습니다. 서버가 실행 중인지 확인해주세요.</p>';
    console.error(err);
  }
}

// 팀장 승인용 커스텀 모달 (브라우저 기본 prompt() 대신) — 취소를 누르면 실제로 아무 처리도 하지 않는다.
function openSupervisorModal(recordId) {
  const overlay = document.createElement("div");
  overlay.className = "cg-modal-overlay";
  overlay.innerHTML = `
    <div class="cg-modal">
      <div class="cg-modal-title">팀장 승인</div>
      <p class="cg-modal-desc">이 위험 조항을 최종 승인하시겠습니까? 필요하면 코멘트를 남겨주세요 (선택).</p>
      <textarea class="cg-modal-textarea" placeholder="팀장 승인 코멘트 (선택)"></textarea>
      <div class="cg-modal-actions">
        <button class="cg-btn cg-btn-secondary cg-modal-cancel">취소</button>
        <button class="cg-btn cg-modal-confirm">최종 승인</button>
      </div>
    </div>
  `;
  document.body.appendChild(overlay);

  const close = () => overlay.remove();
  overlay.addEventListener("click", (e) => {
    if (e.target === overlay) close(); // 바깥 영역 클릭 시에도 취소 처리
  });
  overlay.querySelector(".cg-modal-cancel").addEventListener("click", close);

  overlay.querySelector(".cg-modal-confirm").addEventListener("click", async () => {
    const comment = overlay.querySelector(".cg-modal-textarea").value.trim();
    const confirmBtn = overlay.querySelector(".cg-modal-confirm");
    confirmBtn.disabled = true;
    confirmBtn.textContent = "처리 중...";
    try {
      await fetch(`/api/history/${recordId}/supervisor-approve`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ supervisorComment: comment }),
      });
      close();
      loadHistory();
    } catch (err) {
      console.error(err);
      confirmBtn.disabled = false;
      confirmBtn.textContent = "최종 승인";
    }
  });
}

async function recordHistory({ contractType, clauseText, risk, primaryBasisId, action, comment }) {
  try {
    await fetch("/api/history", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ contractType, clauseText, risk, primaryBasisId, action, comment }),
    });
  } catch (err) {
    console.warn("이력 저장 실패 (분석 결과 자체에는 영향 없음):", err);
  }
}


// ---- 법전 오프닝: 애니메이션 종료 후 제거, 클릭 시 건너뛰기 ----
(function () {
  const opening = document.getElementById("lb-opening");
  if (!opening) return;
  const done = () => { if (opening.parentNode) opening.remove(); };
  opening.addEventListener("click", done);
  setTimeout(done, 2500);
})();
