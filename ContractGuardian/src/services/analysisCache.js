// 조항 분석 결과 캐시. 동일한 (조항 텍스트 + 계약유형) 조합을 다시 분석 요청하면
// Claude API를 재호출하지 않고 캐시된 결과를 즉시 반환하여 비용과 응답시간을 절감한다.
// 파일 기반으로 영속화하여 서버 재시작 후에도 캐시가 유지된다.

import fs from "fs";
import path from "path";
import crypto from "crypto";
import { fileURLToPath } from "url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CACHE_PATH = path.join(__dirname, "..", "..", "data", "analysis_cache.json");
const MAX_CACHE_ENTRIES = 500; // 무한 증식 방지

function loadCache() {
  if (!fs.existsSync(CACHE_PATH)) return {};
  try {
    return JSON.parse(fs.readFileSync(CACHE_PATH, "utf-8"));
  } catch {
    return {};
  }
}

function saveCache(cache) {
  fs.writeFileSync(CACHE_PATH, JSON.stringify(cache));
}

function makeCacheKey(clauseText, contractType, promptVariant) {
  const normalized = `${(clauseText || "").trim()}|${contractType || ""}|${promptVariant || "A"}`;
  return crypto.createHash("sha256").update(normalized).digest("hex");
}

let cache = loadCache();

export function getCached(clauseText, contractType, promptVariant) {
  const key = makeCacheKey(clauseText, contractType, promptVariant);
  return cache[key] || null;
}

export function setCached(clauseText, contractType, promptVariant, value) {
  const key = makeCacheKey(clauseText, contractType, promptVariant);
  cache[key] = { ...value, cachedAt: new Date().toISOString() };

  const keys = Object.keys(cache);
  if (keys.length > MAX_CACHE_ENTRIES) {
    // 가장 오래된 항목부터 정리 (단순 FIFO)
    const sorted = keys.sort((a, b) => new Date(cache[a].cachedAt) - new Date(cache[b].cachedAt));
    for (const k of sorted.slice(0, keys.length - MAX_CACHE_ENTRIES)) delete cache[k];
  }

  saveCache(cache);
}

export function getCacheStats() {
  return { entries: Object.keys(cache).length };
}
