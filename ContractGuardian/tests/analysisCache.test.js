import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CACHE_PATH = path.join(__dirname, "../data/analysis_cache.json");

describe("analysisCache", () => {
  let backupExisted = false;
  let backupContent = null;

  before(() => {
    backupExisted = fs.existsSync(CACHE_PATH);
    if (backupExisted) backupContent = fs.readFileSync(CACHE_PATH, "utf-8");
    if (fs.existsSync(CACHE_PATH)) fs.unlinkSync(CACHE_PATH);
  });

  after(() => {
    if (fs.existsSync(CACHE_PATH)) fs.unlinkSync(CACHE_PATH);
    if (backupExisted) fs.writeFileSync(CACHE_PATH, backupContent);
  });

  test("캐시에 없는 항목은 null을 반환한다", async () => {
    const { getCached } = await import("../src/services/analysisCache.js?t=" + Date.now());
    const result = getCached("존재하지 않는 조항", "용역계약", "A");
    assert.equal(result, null);
  });

  test("저장한 항목은 동일한 키로 조회 가능하다", async () => {
    const { getCached, setCached } = await import("../src/services/analysisCache.js?t=" + Date.now());
    setCached("을은 무제한 책임을 진다.", "용역계약", "A", { result: { risk: "위험" } });
    const result = getCached("을은 무제한 책임을 진다.", "용역계약", "A");
    assert.ok(result);
    assert.equal(result.result.risk, "위험");
  });

  test("계약유형이 다르면 다른 캐시 항목으로 취급한다", async () => {
    const { getCached, setCached } = await import("../src/services/analysisCache.js?t=" + Date.now());
    setCached("동일 조항 텍스트", "용역계약", "A", { result: { risk: "위험" } });
    const diffType = getCached("동일 조항 텍스트", "구매계약", "A");
    assert.equal(diffType, null);
  });

  test("앞뒤 공백 차이는 같은 캐시 키로 정규화된다", async () => {
    const { getCached, setCached } = await import("../src/services/analysisCache.js?t=" + Date.now());
    setCached("  공백 테스트 조항  ", "용역계약", "A", { result: { risk: "안전" } });
    const result = getCached("공백 테스트 조항", "용역계약", "A");
    assert.ok(result, "trim된 텍스트로도 캐시가 조회되어야 함");
  });
});
