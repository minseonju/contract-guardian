import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import { callLLM } from "../src/llm/llmProvider.js";

describe("callLLM (OpenAI 우선 → Claude 폴백, 기본 우선순위)", () => {
  let originalFetch;
  let savedAnthropicKey, savedOpenAIKey, savedPrimary;

  before(() => {
    originalFetch = global.fetch;
    savedAnthropicKey = process.env.ANTHROPIC_API_KEY;
    savedOpenAIKey = process.env.OPENAI_API_KEY;
    savedPrimary = process.env.PRIMARY_LLM_PROVIDER;
  });

  after(() => {
    global.fetch = originalFetch;
    if (savedAnthropicKey !== undefined) process.env.ANTHROPIC_API_KEY = savedAnthropicKey;
    else delete process.env.ANTHROPIC_API_KEY;
    if (savedOpenAIKey !== undefined) process.env.OPENAI_API_KEY = savedOpenAIKey;
    else delete process.env.OPENAI_API_KEY;
    if (savedPrimary !== undefined) process.env.PRIMARY_LLM_PROVIDER = savedPrimary;
    else delete process.env.PRIMARY_LLM_PROVIDER;
  });

  test("기본값(PRIMARY_LLM_PROVIDER 미설정)이면 OpenAI를 1순위로 시도한다", async () => {
    delete process.env.PRIMARY_LLM_PROVIDER;
    process.env.ANTHROPIC_API_KEY = "test-key";
    process.env.OPENAI_API_KEY = "test-key";

    let claudeCalled = false;
    global.fetch = async (url) => {
      if (url.includes("anthropic")) {
        claudeCalled = true;
        return { ok: true, json: async () => ({ content: [{ type: "text", text: "claude" }], stop_reason: "end_turn" }) };
      }
      if (url.includes("openai")) {
        return { ok: true, json: async () => ({ choices: [{ message: { content: "openai 응답" } }] }) };
      }
      throw new Error("알 수 없는 URL");
    };

    const result = await callLLM({ systemPrompt: "test", messages: [{ role: "user", content: "hi" }] });
    assert.equal(result.provider, "openai");
    assert.equal(result.text, "openai 응답");
    assert.equal(claudeCalled, false, "OpenAI가 1순위이므로 Claude는 호출되지 않아야 함");
  });

  test("OpenAI 호출이 실패하면 Claude로 폴백한다", async () => {
    delete process.env.PRIMARY_LLM_PROVIDER;
    process.env.ANTHROPIC_API_KEY = "test-key";
    process.env.OPENAI_API_KEY = "test-key";

    global.fetch = async (url) => {
      if (url.includes("openai")) {
        return { ok: false, status: 401, text: async () => "invalid api key" };
      }
      if (url.includes("anthropic")) {
        return { ok: true, json: async () => ({ content: [{ type: "text", text: "claude 폴백 응답" }], stop_reason: "end_turn" }) };
      }
      throw new Error("알 수 없는 URL");
    };

    const result = await callLLM({ systemPrompt: "test", messages: [{ role: "user", content: "hi" }] });
    assert.equal(result.provider, "claude");
    assert.equal(result.text, "claude 폴백 응답");
  });

  test("PRIMARY_LLM_PROVIDER=claude로 설정하면 Claude가 1순위가 된다", async () => {
    process.env.PRIMARY_LLM_PROVIDER = "claude";
    process.env.ANTHROPIC_API_KEY = "test-key";
    process.env.OPENAI_API_KEY = "test-key";

    let openaiCalled = false;
    global.fetch = async (url) => {
      if (url.includes("anthropic")) {
        return { ok: true, json: async () => ({ content: [{ type: "text", text: "claude 우선" }], stop_reason: "end_turn" }) };
      }
      if (url.includes("openai")) {
        openaiCalled = true;
        return { ok: true, json: async () => ({ choices: [{ message: { content: "openai" } }] }) };
      }
      throw new Error("알 수 없는 URL");
    };

    const result = await callLLM({ systemPrompt: "test", messages: [{ role: "user", content: "hi" }] });
    assert.equal(result.provider, "claude");
    assert.equal(openaiCalled, false);
  });

  test("두 프로바이더 모두 실패하면 최종적으로 에러를 던진다", async () => {
    delete process.env.PRIMARY_LLM_PROVIDER;
    process.env.ANTHROPIC_API_KEY = "test-key";
    process.env.OPENAI_API_KEY = "test-key";

    global.fetch = async () => ({ ok: false, status: 500, text: async () => "서버 오류" });

    await assert.rejects(() => callLLM({ systemPrompt: "test", messages: [{ role: "user", content: "hi" }] }));
  });

  test("Claude 키가 아예 없어도 OpenAI만으로 정상 동작한다 (지금 실제 상황과 동일)", async () => {
    delete process.env.PRIMARY_LLM_PROVIDER;
    delete process.env.ANTHROPIC_API_KEY;
    process.env.OPENAI_API_KEY = "test-key";

    global.fetch = async (url) => {
      if (url.includes("openai")) {
        return { ok: true, json: async () => ({ choices: [{ message: { content: "openai만 사용됨" } }] }) };
      }
      throw new Error("Claude가 호출되면 안 됨 (키 없음, 그리고 OpenAI가 1순위)");
    };

    const result = await callLLM({ systemPrompt: "test", messages: [{ role: "user", content: "hi" }] });
    assert.equal(result.provider, "openai");
  });
});
