// 검색용 임베딩 엔진 선택과 이중화.
// 1순위: 다국어 신경망 임베딩 (transformers.js — 서버 프로세스 안에서 로컬 실행).
// 2순위(폴백): 모델 로드 실패 시 TF-IDF 엔진으로 자동 전환하여 서비스가 중단되지 않게 한다.
//
// 신경망 임베딩을 외부 임베딩 API가 아닌 로컬로 실행하는 것은 성능이 아니라 기밀성 요건이다.
// 조항 텍스트가 검색·임베딩 단계에서 외부로 전송되지 않아야 하므로(심화설계서 5.6절),
// 외부 전송 지점은 가명화를 거친 LLM 판정 호출 한 곳으로 한정된다.
// 어느 엔진이 실제로 로드되었는지는 engineInfo.type으로 노출되며,
// 판정불가 임계값이 엔진별로 다르므로(scoring.js) 이 타입 정보가 게이트 분기에 쓰인다.
import { createTfidfEngine } from "./tfidf.js";

let cachedEngine = null;
let cachedType = null;

async function tryLoadNeuralEngine() {
  const { pipeline } = await import("@xenova/transformers");
  const extractor = await pipeline(
    "feature-extraction",
    "Xenova/paraphrase-multilingual-MiniLM-L12-v2"
  );
  return {
    async prepare() {
      /* 신경망 임베딩은 코퍼스 사전 학습이 필요 없다 */
    },
    async embed(text) {
      const output = await extractor(text, { pooling: "mean", normalize: true });
      return Array.from(output.data);
    },
    similarity(a, b) {
      // normalize: true 이므로 내적(dot product) = 코사인 유사도
      let dot = 0;
      for (let i = 0; i < a.length; i++) dot += a[i] * b[i];
      return dot;
    },
  };
}

// 하이브리드 엔진: 신경망(dense, 의미·동의어)과 TF-IDF(sparse, 정확한 어휘)를 가중 결합한다.
// 도입 배경 (2026-07-08 실측): 코퍼스를 900+ 조문으로 확장하자 다국어 MiniLM 임베딩이
// 한국어 법령 조문을 변별하지 못해 점수가 0.50~0.63 좁은 띠에 뭉쳤고(무관 조문도 상위권),
// 정답 조문(하도급법 제13조)이 20위로 밀리는 문제가 확인됐다. TF-IDF 단독은 같은 조항에서
// 5위로 훨씬 나았으며, 5:5 블렌딩 시 상호 보완이 실측으로 확인되어 하이브리드를 기본으로 한다.
// 순수 팩토리로 분리하여 신경망 모델 없이도(스텁 엔진으로) 단위 테스트가 가능하다.
export function createHybridEngine(dense, sparse, denseWeight = 0.5) {
  const w = denseWeight;
  return {
    async prepare(corpus) {
      await dense.prepare(corpus);
      await sparse.prepare(corpus);
    },
    async embed(text) {
      return { d: await dense.embed(text), s: await sparse.embed(text) };
    },
    similarity(a, b) {
      return w * dense.similarity(a.d, b.d) + (1 - w) * sparse.similarity(a.s, b.s);
    },
  };
}

// 신경망 임베딩을 우선 시도하고, 성공 시 TF-IDF와 결합한 하이브리드 엔진을 반환한다.
// 로드 실패(네트워크 제약, 네이티브 모듈 설치 실패 등) 시 TF-IDF 단독으로 자동 전환한다.
export async function getSearchEngine() {
  if (cachedEngine) return { engine: cachedEngine, type: cachedType };

  try {
    const neural = await tryLoadNeuralEngine();
    cachedEngine = createHybridEngine(neural, createTfidfEngine(), 0.5);
    cachedType = "hybrid (neural 0.5 + tfidf 0.5)";
    console.log("[검색엔진] 하이브리드 엔진 준비 완료 →", cachedType);
  } catch (err) {
    console.warn("[검색엔진] 신경망 임베딩 로드 실패, TF-IDF 벡터 유사도로 폴백합니다.");
    console.warn("[검색엔진] 사유:", err.message.split("\n")[0]);
    cachedEngine = createTfidfEngine();
    cachedType = "tfidf-fallback";
  }
  return { engine: cachedEngine, type: cachedType };
}
