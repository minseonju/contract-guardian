import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
// 저장소 모듈이 실제로 쓰는 두 경로를 모두 백업·복원 대상으로 삼는다.
// (better-sqlite3 로드 성공 환경에서는 SQLite 파일이, 실패 환경에서는 JSON 파일이 쓰인다)
const JSON_PATH = path.join(__dirname, "../data/history.json");
const DB_PATH = path.join(__dirname, "../src/services/history.db");

describe("historyStore 2단계 승인 워크플로우 (SQLite 또는 JSON 폴백)", () => {
  const backups = new Map();

  before(() => {
    for (const p of [JSON_PATH, DB_PATH]) {
      if (fs.existsSync(p)) {
        backups.set(p, fs.readFileSync(p));
        fs.unlinkSync(p);
      }
    }
  });

  after(() => {
    for (const p of [JSON_PATH, DB_PATH]) {
      if (fs.existsSync(p)) fs.unlinkSync(p);
      if (backups.has(p)) fs.writeFileSync(p, backups.get(p));
    }
  });

  test("위험 등급 승인은 pending_supervisor 상태로 저장되고, 팀장 승인 후 supervisor_approved로 바뀐다", async () => {
    // better-sqlite3가 없는 환경(이 샌드박스)에서는 자동으로 JSON 폴백을 사용하게 된다.
    const { getHistoryStore } = await import("../src/services/historyStore.js?t=" + Date.now());
    const store = await getHistoryStore();

    store.addRecord({
      timestamp: new Date().toISOString(),
      contractType: "용역계약",
      clauseText: "을은 무제한 책임을 진다.",
      risk: "위험",
      primaryBasisId: "kb-001",
      action: "approved",
      comment: "",
      status: "pending_supervisor",
    });

    const records = store.listRecords({ limit: 10 });
    const record = records.find((r) => r.clauseText === "을은 무제한 책임을 진다.");
    assert.ok(record, "레코드가 저장되어야 함");
    assert.equal(record.status, "pending_supervisor");

    const updated = store.updateSupervisorApproval(record.id, { supervisorComment: "확인함" });
    assert.equal(updated.status, "supervisor_approved");
    assert.equal(updated.supervisorComment, "확인함");

    const recordsAfter = store.listRecords({ limit: 10 });
    const recordAfter = recordsAfter.find((r) => r.id === record.id);
    assert.equal(recordAfter.status, "supervisor_approved");
  });

  test("존재하지 않는 id에 대한 팀장승인 요청은 null을 반환한다", async () => {
    const { getHistoryStore } = await import("../src/services/historyStore.js?t=" + Date.now());
    const store = await getHistoryStore();
    const result = store.updateSupervisorApproval(999999, { supervisorComment: "" });
    assert.equal(result, null);
  });
});
