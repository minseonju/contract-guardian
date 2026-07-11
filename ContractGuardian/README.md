# Contract Guardian

계약서 위험조항 검토 AI Agent — 법무 담당자를 위한 RAG 기반 근거제시 프로토타입.

계약 조항을 법령 원문·판례·법령해석례·사내기준(총 925건)과 대조하여 위험도(위험/주의/안전/판정불가)를 판정하고, 원문 대조로 검증된 인용과 대안 문구를 제시합니다. 환각은 판정 파이프라인의 가드레일(판정불가 게이트, 인용 검증, 방향 비대칭 조정)로 구조적으로 통제하고, 기밀은 로컬 검색·가명화로 외부 전송 경로를 한정합니다.

## 프로젝트 구조

```
contract-guardian/
├── server.js               # Express 서버 · API 라우팅 · 판정 파이프라인 조립
├── src/
│   ├── llm/                # LLM 계층
│   │   ├── llmProvider.js      #   멀티 프로바이더 추상화 (Claude/GPT, temperature 0 기본)
│   │   ├── promptVariants.js   #   프롬프트 변형 A/B/C (A/B 평가로 A 채택)
│   │   └── reactAgent.js       #   ReAct 자율 조사 루프 (실험 기능, 도구 2종)
│   ├── search/             # 하이브리드 검색 계층
│   │   ├── embeddings.js       #   로컬 신경망 임베딩 (transformers.js, 외부 미전송)
│   │   ├── tfidf.js            #   TF-IDF 엔진
│   │   └── scoring.js          #   블렌딩(0.5/0.5) · 가점 · 판정불가 임계값(실측 캘리브레이션)
│   ├── guardrails/         # 신뢰성·기밀성 가드레일
│   │   ├── guardrail.js        #   인용 원문 대조 검증 · 판정값 검증 · KB 거버넌스 경고
│   │   ├── conflictChecker.js  #   조항 간 모순 탐지 (파서 검증 · few-shot 기준)
│   │   ├── piiScanner.js       #   개인정보 패턴 탐지·마스킹
│   │   ├── pseudonymizer.js    #   기밀정보(상호·금액) 가명화·복원
│   │   └── guardrailArchitecture.js  # 파이프라인 단계 정의(단일 출처)
│   ├── services/           # 도메인 서비스
│   │   ├── analysisCache.js    #   분석 결과 캐시 (비용·재현성)
│   │   ├── historyStore.js     #   승인 이력 (2단계 HITL)
│   │   ├── clauseSplitter.js   #   계약서 조항 자동 분리
│   │   ├── reportGenerator.js  #   검토 보고서 Word 생성
│   │   └── lawApi.js           #   국가법령정보센터 연동·근거 상세 조회
│   └── kb/
│       └── buildChunks.js      #   지식베이스 청크 구성 · 요약 대체(superseding) 로직
├── scripts/
│   └── ingestSources.js    # 법령·판례·해석례 수집 (배포 전 1회 실행, 결과는 data/에 포함됨)
├── data/
│   ├── knowledge_base.json     # 사내기준 (거버넌스 메타데이터 포함)
│   └── external_sources.json   # 공식 원문 893청크 (법령 5건 전체 조문 882 + 판례 2 + 해석례 9)
├── public/                 # 프런트엔드 (바닐라 JS)
├── eval/                   # ★ 평가셋 및 자동 평가 스크립트 (아래 '평가 방법' 참조)
│   ├── testset.json            #   라벨링 평가셋 28건 (위험 11 · 주의 2 · 안전 11 · 판정불가 4)
│   └── evaluate.js             #   정확도 · 안전 정밀도 · 위험 누락 · 환각 회피율 자동 산출
├── demo/                   # 데모용 샘플 계약서
├── tests/                  # 단위·통합 테스트 176건 (LLM 호출 없이 실행 가능)
└── docs/                   # 아키텍처 · 업무 흐름 다이어그램 · CODE_MAP.md(보고서 개념→코드 위치 대응표)
```

## 빠른 시작

```bash
# 1. 의존성 설치 (Node.js 18+)
npm install

# 2. API 키 설정
cp .env.example .env
#    .env 파일을 열어 ANTHROPIC_API_KEY (또는 OPENAI_API_KEY)를 입력

# 3. 서버 실행
npm start
#    → http://localhost:3000 접속
```

지식베이스(법령 원문 등)는 `data/`에 포함되어 있으므로 별도 수집 없이 바로 실행됩니다.

## 사용 방법

- **단일 조항 분석**: 조항 텍스트와 계약 유형을 입력하면 판정·근거(검증된 인용, 원문 카드)·대안 문구를 제시합니다.
- **계약서 전체 업로드**: PDF/DOCX/TXT를 조항 단위로 분리해 일괄 분석하고, 조항 간 모순을 별도 검토하며, 검토 보고서(Word)를 생성합니다. `demo/` 폴더의 샘플로 바로 시험할 수 있습니다.
- **승인 이력**: 위험 판정은 검토 코멘트 작성 후에만 승인되며, 팀장 최종 승인의 2단계 워크플로를 제공합니다.

## 테스트

```bash
npm test        # 단위·통합 테스트 176건 — API 키 불필요
```

가드레일(인용 검증·판정불가·비대칭 조정), 검색 스코어링, 가명화, 조항 분리, 모순 탐지 파서 등 핵심 로직을 검증합니다.

## 평가 방법 (라벨링 평가셋)

`eval/testset.json`은 정답 라벨이 부여된 28건의 평가셋입니다 — 지식베이스 커버리지 안의 조항 24건과, 환각 유도를 위한 커버리지 밖 조항 4건(정답: 판정불가)으로 구성됩니다.

```bash
# 서버를 켠 상태에서 (API 키 필요)
npm run eval          # 채택 프롬프트(A) 평가
npm run eval:b        # 대조 프롬프트(B) 평가 — A/B 비교 재현
```

산출 지표: 전체 정확도, 안전 정밀도(안전 판정 중 실제 안전 비율), 위험→안전 누락 건수, 환각 회피율, 과잉경고율. 채택 구성(하이브리드 검색 + 프롬프트 A)의 실측치는 정확도 85.7%, 안전 정밀도 100%, 위험→안전 누락 0건입니다. 분석 캐시가 적용되므로 동일 평가의 재실행은 API 비용 없이 재현됩니다.

## 아키텍처

판정 파이프라인: 기밀 전처리(로컬) → 하이브리드 검색(로컬) → 판정불가 게이트 → LLM 판정(temperature 0) → 인용 검증(실패 시 1회 재시도) → 방향 비대칭 조정 → 사람의 승인. 상세 구조는 `docs/architecture.png`(상태 그래프), 담당자 관점 흐름은 `docs/workflow.png` 참조. 보고서의 각 설계 개념이 코드 어디에 구현되어 있는지는 `docs/CODE_MAP.md`에 정리되어 있습니다. 모듈 계층과 기밀 경계의 시스템 구성도는 `docs/system_architecture.png` 참조.

## 보안 유의사항

- `.env`는 커밋 대상이 아닙니다 (`.gitignore` 등록). 키 없이 받은 사람은 `.env.example`을 복사해 사용합니다.
- 임베딩·검색·인용 검증은 전부 서버 프로세스 내 로컬 실행이며, 외부 전송은 가명화를 거친 LLM 판정 호출 한 지점으로 한정됩니다.
