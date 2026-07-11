# CODE MAP — 보고서 개념과 코드 위치의 대응표

최종보고서·심화설계서에서 서술한 설계가 코드 어디에 구현되어 있는지의 안내서입니다.
읽는 순서 제안: 이 문서 → `server.js` 상단 헤더 → `analyzeClause()` → 관심 있는 가드레일 모듈.

## 1. 판정 파이프라인 (보고서 5.7절, 그림 3)

| 단계 | 코드 위치 | 핵심 함수 |
| --- | --- | --- |
| 하이브리드 검색 (신경망 0.5 + TF-IDF 0.5 + 가점) | `server.js` `retrieve()`, `src/search/scoring.js` | `rankScored()`, `countTitleHits()` |
| ① 판정불가(abstain) 게이트 — LLM 호출 전 차단 | `server.js` `analyzeClause()` 단계 ①, `src/search/scoring.js` | `shouldAbstain()`, `getAbstainThreshold()` (엔진별 임계값: TF-IDF 0.30 / 신경망 0.50, 실측 캘리브레이션) |
| ② 기밀 전처리 (PII 마스킹 + 가역 가명화) | `src/guardrails/piiScanner.js`, `src/guardrails/pseudonymizer.js` | `maskPII()`, `createPseudonymizer()` |
| ③ LLM 판정 (temperature 0, 프롬프트 A) | `src/llm/llmProvider.js`, `src/llm/promptVariants.js` | `callLLM()`, `PROMPT_A` |
| ④ 출력 검증 (판정값 화이트리스트 + 인용 원문 대조) | `src/guardrails/guardrail.js` | `normalizeRisk()`, `verifyCitation()` (생략부호 분할 인용은 조각별 순서까지 검증) |
| ⑤ 검증 실패 시 1회 재시도 (지시 강화) | `server.js` `analyzeClause()` 단계 ③~⑥ 블록 | — |
| ⑥ 방향 비대칭 조정 (미검증 안전→주의 상향, 미검증 위험은 유지+태그) | `src/guardrails/guardrail.js` | `enforceCitation()` |
| ⑦ Human-in-the-loop (2단계 승인, 감사 이력) | `src/services/historyStore.js`, `public/script.js` 승인 이력 탭 | `getHistoryStore()`, 위험 등급 승인 시 `pending_supervisor` 상태 |

## 2. 환각의 세 경로와 대응 (심화설계서 2장)

| 경로 | 대응 장치 | 코드 위치 |
| --- | --- | --- |
| 경로 1: 근거 자체의 오류 (자작 요약) | 공식 원문 인덱싱 + 요약 대체(superseding) | `scripts/ingestSources.js`, `src/kb/buildChunks.js` `computeSupersededIds()` |
| 경로 2: 근거 없는 판정 | 판정불가 게이트 (LLM 호출 전 차단) + "근거 없음은 안전이 아니다" 프롬프트 규칙 | `shouldAbstain()`, `PROMPT_A` |
| 경로 3: 근거의 왜곡 인용 | verbatim 인용 강제 + 서버 측 문자열 대조 | `verifyCitation()`, `enforceCitation()` |

## 3. 기밀정보 통제 4계층 (심화설계서 3장)

| 계층 | 코드에서의 구현 | 비고 |
| --- | --- | --- |
| 1. 계약적 통제 | (운영 정책 — 코드 밖) | 도입 시 약관·DPA 체결 사항 |
| 2. 아키텍처 통제 | `src/llm/llmProvider.js` (라우팅 뼈대) | 프라이빗 엔드포인트·온프레미스 확장의 기반 |
| 3. 데이터 최소화 | `src/guardrails/pseudonymizer.js` (가역 가명화, 모든 LLM 경로에 적용), `src/search/embeddings.js` (임베딩 로컬 실행) | 외부 전송 지점은 가명화된 LLM 호출 한 곳 |
| 4. 거버넌스 | `src/services/historyStore.js` (2단계 승인·감사 이력), 이력 저장 전 `maskPII()` | `server.js` `/api/history` |

## 4. 보고서 6.3절 "반복 개선 기록"의 코드 흔적

| 개선 기록 | 남아 있는 코드 |
| --- | --- |
| 근거 오귀속(정답 조문 20위) → 하이브리드 전환 + 제목 가점 | `src/search/scoring.js`의 블렌딩 비율과 `countTitleHits()` 가점 |
| 판정 변동성 3층위 분해 → temperature 0 + 경계 규칙 | `llmProvider.js`의 기본 temperature 주석, `PROMPT_A`의 위험/주의 경계 규칙 |
| 인용 검증 오탐 3유형 → 재시도·생략부호 조각 검증·대조 범위 확장 | `guardrail.js` `verifyCitation()`의 생략부호 분기, `reactAgent.js`의 관찰 텍스트 수집 |
| 모순 검토 비일관성 → 파서 검증 + 캐시 + 정례·반례 | `src/guardrails/conflictChecker.js` `parseConflictResponse()`, 프롬프트 내 정례·반례 |
| 실전 계약서 검증 → 조항 분리기 3계층화 + 본문 한도 확대 | `src/services/clauseSplitter.js`의 3단 패턴, `server.js`의 `express.json({ limit: "5mb" })` |

## 5. 평가와 테스트

- `eval/testset.json` — 라벨링 평가셋 28건 (위험 11 · 주의 2 · 안전 11 · 판정불가 4)
- `eval/evaluate.js` — 정확도·안전 정밀도·위험 누락·환각 회피율·인용 검증 통과율 산출. `npm run eval:a` / `eval:b`로 프롬프트 A/B 대조 실험 재현 가능 (보고서 6.2절 표의 수치)
- `tests/` — 자동 회귀 테스트 176건(17개 파일), `npm test` 한 번으로 API 키 없이 전부 실행. 파일명이 보호 대상 모듈과 1:1 대응 (예: `citationAndAbstain.test.js` = 인용 검증·판정불가 게이트)

## 6. 의도된 설계 결정 요약

- **에이전트 프레임워크 미사용**: 가드레일 분기·재시도·보류라는 제어 흐름 자체가 본 과제의 핵심이므로 직접 구현. 각 구성요소의 LangChain/LangGraph 대응은 심화설계서 5.1절의 표 참조.
- **이중 안전망 패턴의 반복 적용**: 신경망 임베딩→TF-IDF, SQLite→JSON, OpenAI→Claude. 어느 한 의존성의 실패가 서비스 중단으로 이어지지 않는다.
- **조문 단위 청킹**: 법령 조문은 자기완결적 의미 단위이므로 인위적 분할 없이 조문번호를 출처 식별자로 사용 (`src/kb/buildChunks.js`).
