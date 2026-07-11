// 순수 자바스크립트로 구현한 TF-IDF 벡터 유사도 검색 엔진.
// 한국어 형태소 분석기 없이도 어절 토큰 + 문자 바이그램을 함께 사용해
// 부분 일치(예: "위약금" vs "위약금을")를 포착한다.
// 외부 API 호출이나 모델 다운로드가 전혀 없어 완전히 무료·오프라인으로 동작한다.

function tokenize(text) {
  const cleaned = text.replace(/[^가-힣a-zA-Z0-9\s]/g, " ");
  const words = cleaned.split(/\s+/).filter(Boolean);
  const tokens = [...words];
  for (const w of words) {
    if (w.length <= 2) continue;
    for (let i = 0; i < w.length - 1; i++) {
      tokens.push(w.slice(i, i + 2));
    }
  }
  return tokens;
}

function termFreq(tokens) {
  const tf = {};
  for (const t of tokens) tf[t] = (tf[t] || 0) + 1;
  return tf;
}

function magnitude(vec) {
  let sum = 0;
  for (const k in vec) sum += vec[k] * vec[k];
  return Math.sqrt(sum);
}

export function createTfidfEngine() {
  let idf = {};
  let ready = false;

  return {
    // 지식베이스(코퍼스) 전체를 기반으로 IDF(역문서빈도)를 미리 계산해둔다.
    async prepare(corpusTexts) {
      const df = {};
      const docTokenSets = corpusTexts.map((t) => new Set(tokenize(t)));
      for (const tokenSet of docTokenSets) {
        for (const term of tokenSet) df[term] = (df[term] || 0) + 1;
      }
      const N = corpusTexts.length;
      idf = {};
      for (const term in df) {
        idf[term] = Math.log(N / (1 + df[term])) + 1;
      }
      ready = true;
    },

    // 텍스트 하나를 TF-IDF 희소 벡터(sparse object)로 변환한다.
    async embed(text) {
      if (!ready) throw new Error("TF-IDF 엔진이 prepare() 없이 호출되었습니다.");
      const tf = termFreq(tokenize(text));
      const vec = {};
      for (const term in tf) {
        if (idf[term] === undefined) continue; // 코퍼스에 없던 단어는 무시
        vec[term] = tf[term] * idf[term];
      }
      return vec;
    },

    // 두 희소 벡터 간 코사인 유사도
    similarity(a, b) {
      let dot = 0;
      const smaller = Object.keys(a).length < Object.keys(b).length ? a : b;
      const larger = smaller === a ? b : a;
      for (const k in smaller) {
        if (larger[k] !== undefined) dot += smaller[k] * larger[k];
      }
      const magA = magnitude(a);
      const magB = magnitude(b);
      if (magA === 0 || magB === 0) return 0;
      return dot / (magA * magB);
    },
  };
}
