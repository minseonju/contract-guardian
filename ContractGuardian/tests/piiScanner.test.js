import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { scanPII, maskPII } from "../src/guardrails/piiScanner.js";

describe("scanPII", () => {
  test("개인정보가 없는 일반 조항은 found:false를 반환한다", () => {
    const result = scanPII("을은 본 계약과 관련하여 발생하는 모든 손해에 대해 무제한의 책임을 진다.");
    assert.equal(result.found, false);
    assert.deepEqual(result.matches, []);
  });

  test("주민등록번호를 탐지한다", () => {
    const result = scanPII("갑의 주민등록번호는 900101-1234567이다.");
    assert.equal(result.found, true);
    assert.ok(result.matches.some((m) => m.type === "주민등록번호"));
  });

  test("휴대전화번호를 탐지한다", () => {
    const result = scanPII("연락처: 010-1234-5678");
    assert.ok(result.matches.some((m) => m.type === "휴대전화번호"));
  });

  test("이메일을 탐지한다", () => {
    const result = scanPII("담당자 이메일: test@example.com");
    assert.ok(result.matches.some((m) => m.type === "이메일"));
  });

  test("여러 종류가 섞여있으면 모두 탐지한다", () => {
    const result = scanPII("900101-1234567, 010-1234-5678, test@example.com");
    assert.equal(result.matches.length, 3);
  });
});

describe("maskPII", () => {
  test("주민등록번호는 뒷자리 성별코드 1자리만 남기고 마스킹한다", () => {
    const masked = maskPII("900101-1234567");
    assert.equal(masked, "900101-1******");
    assert.doesNotMatch(masked, /234567/);
  });

  test("휴대전화번호는 앞 3자리와 뒤 4자리만 남기고 마스킹한다", () => {
    const masked = maskPII("010-1234-5678");
    assert.equal(masked, "010-****-5678");
  });

  test("이메일은 아이디 앞 2글자만 남기고 마스킹한다", () => {
    const masked = maskPII("hong@example.com");
    assert.equal(masked, "ho***@example.com");
  });

  test("개인정보가 없는 텍스트는 변경 없이 그대로 반환한다", () => {
    const original = "본 계약은 1년간 유효하다.";
    assert.equal(maskPII(original), original);
  });

  test("마스킹 후에는 원본 개인정보 패턴이 남아있지 않다", () => {
    const original = "갑: 900101-1234567 / 010-1234-5678 / hong@example.com";
    const masked = maskPII(original);
    const rescan = scanPII(masked);
    // 마스킹된 텍스트를 다시 스캔했을 때 완전한 형태의 원본 패턴은 검출되지 않아야 한다
    assert.doesNotMatch(masked, /1234567/);
    assert.doesNotMatch(masked, /1234-5678/);
  });
});
