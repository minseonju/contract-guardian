// 승인/반려 이력을 저장하는 모듈.
// 1순위: better-sqlite3 (실제 SQLite 파일, 네이티브 모듈)
// 2순위(폴백): 위 모듈 로드 실패 시 JSON 파일 기반 저장소로 자동 전환
// (신경망 임베딩 → TF-IDF 폴백과 동일한 이중 안전망 패턴)
//
// status 값: "approved"(단순승인, 위험 아닌 등급) | "pending_supervisor"(팀장승인 대기, 위험 등급)
//           | "supervisor_approved"(팀장 최종승인) | "rejected"(반려)

import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DB_PATH = path.join(__dirname, "history.db");
const JSON_PATH = path.join(__dirname, "..", "..", "data", "history.json");

let backend = null;

function createSqliteBackend() {
  return import("better-sqlite3").then(({ default: Database }) => {
    const db = new Database(DB_PATH);
    db.exec(`
      CREATE TABLE IF NOT EXISTS approval_history (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        timestamp TEXT NOT NULL,
        contractType TEXT,
        clauseText TEXT,
        risk TEXT,
        primaryBasisId TEXT,
        action TEXT NOT NULL,
        comment TEXT,
        status TEXT NOT NULL DEFAULT 'approved',
        supervisorComment TEXT,
        supervisorTimestamp TEXT
      )
    `);
    // 기존 DB(컬럼 없는 버전)와의 호환을 위해 누락된 컬럼을 안전하게 추가 시도
    const cols = db.prepare(`PRAGMA table_info(approval_history)`).all().map((c) => c.name);
    if (!cols.includes("status")) db.exec(`ALTER TABLE approval_history ADD COLUMN status TEXT NOT NULL DEFAULT 'approved'`);
    if (!cols.includes("supervisorComment")) db.exec(`ALTER TABLE approval_history ADD COLUMN supervisorComment TEXT`);
    if (!cols.includes("supervisorTimestamp")) db.exec(`ALTER TABLE approval_history ADD COLUMN supervisorTimestamp TEXT`);

    const insertStmt = db.prepare(`
      INSERT INTO approval_history (timestamp, contractType, clauseText, risk, primaryBasisId, action, comment, status)
      VALUES (@timestamp, @contractType, @clauseText, @risk, @primaryBasisId, @action, @comment, @status)
    `);

    return {
      type: "sqlite",
      addRecord(record) {
        insertStmt.run(record);
      },
      listRecords({ limit = 50, offset = 0 } = {}) {
        return db.prepare(`SELECT * FROM approval_history ORDER BY id DESC LIMIT ? OFFSET ?`).all(limit, offset);
      },
      getStats() {
        const rows = db
          .prepare(`SELECT action, risk, COUNT(*) as cnt FROM approval_history GROUP BY action, risk`)
          .all();
        const total = db.prepare(`SELECT COUNT(*) as cnt FROM approval_history`).get().cnt;
        return { total, breakdown: rows };
      },
      updateSupervisorApproval(id, { supervisorComment }) {
        db.prepare(
          `UPDATE approval_history SET status = 'supervisor_approved', supervisorComment = ?, supervisorTimestamp = ? WHERE id = ?`
        ).run(supervisorComment || "", new Date().toISOString(), id);
        // 미존재 id일 때 better-sqlite3의 get()은 undefined를 반환하므로,
        // JSON 폴백 백엔드와 동일하게 null로 정규화한다 (백엔드 간 반환 계약 통일).
        return db.prepare(`SELECT * FROM approval_history WHERE id = ?`).get(id) ?? null;
      },
    };
  });
}

function createJsonBackend() {
  function readAll() {
    if (!fs.existsSync(JSON_PATH)) return [];
    try {
      return JSON.parse(fs.readFileSync(JSON_PATH, "utf-8"));
    } catch {
      return [];
    }
  }
  function writeAll(records) {
    fs.writeFileSync(JSON_PATH, JSON.stringify(records, null, 2));
  }

  return {
    type: "json-fallback",
    addRecord(record) {
      const records = readAll();
      const nextId = records.length > 0 ? Math.max(...records.map((r) => r.id)) + 1 : 1;
      records.push({ id: nextId, status: "approved", ...record });
      writeAll(records);
    },
    listRecords({ limit = 50, offset = 0 } = {}) {
      const records = readAll().sort((a, b) => b.id - a.id);
      return records.slice(offset, offset + limit);
    },
    getStats() {
      const records = readAll();
      const total = records.length;
      const map = {};
      for (const r of records) {
        const key = `${r.action}|${r.risk}`;
        map[key] = (map[key] || 0) + 1;
      }
      const breakdown = Object.entries(map).map(([key, cnt]) => {
        const [action, risk] = key.split("|");
        return { action, risk, cnt };
      });
      return { total, breakdown };
    },
    updateSupervisorApproval(id, { supervisorComment }) {
      const records = readAll();
      const idx = records.findIndex((r) => r.id === id);
      if (idx === -1) return null;
      records[idx] = {
        ...records[idx],
        status: "supervisor_approved",
        supervisorComment: supervisorComment || "",
        supervisorTimestamp: new Date().toISOString(),
      };
      writeAll(records);
      return records[idx];
    },
  };
}

export async function getHistoryStore() {
  if (backend) return backend;
  try {
    backend = await createSqliteBackend();
    console.log("[이력저장소] SQLite 백엔드 로드 성공 →", DB_PATH);
  } catch (err) {
    console.warn("[이력저장소] SQLite 로드 실패, JSON 파일 저장소로 폴백합니다.");
    console.warn("[이력저장소] 사유:", err.message.split("\n")[0]);
    backend = createJsonBackend();
  }
  return backend;
}
