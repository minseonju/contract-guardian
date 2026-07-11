import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import { buildTools, executeTool, runReActLoop } from "../src/llm/reactAgent.js";

const mockKnowledgeBase = [
  {
    id: "kb-001",
    source: "사내기준",
    name: "손해배상 상한 기준",
    keywords: ["손해", "배상"],
    summary: "손해배상은 150% 한도.",
  },
  { id: "kb-002", source: "법령", name: "하도급법 대금지급 규정", keywords: ["대금"], summary: "60일 이내 지급." },
];

describe("buildTools", () => {
  test("두 가지 도구 스키마를 생성한다", () => {
    const tools = buildTools(mockKnowledgeBase);
    const names = tools.map((t) => t.name);
    assert.ok(names.includes("search_knowledge_base"));
    assert.ok(names.includes("get_law_article_detail"));
  });
});

describe("executeTool", () => {
  test("search_knowledge_base는 retrieveFn 결과를 요약해서 반환한다", async () => {
    const mockRetrieve = async () => [
      { doc: mockKnowledgeBase[0], rawScore: 0.5 },
      { doc: mockKnowledgeBase[1], rawScore: 0.3 },
    ];
    const result = await executeTool(
      "search_knowledge_base",
      { query: "손해배상" },
      { knowledgeBase: mockKnowledgeBase, retrieveFn: mockRetrieve }
    );
    assert.match(result, /손해배상 상한 기준/);
  });

  test("알 수 없는 도구명은 에러 문자열을 반환한다 (throw하지 않음)", async () => {
    const result = await executeTool("존재하지않는도구", {}, { knowledgeBase: mockKnowledgeBase, retrieveFn: async () => [] });
    assert.match(result, /알 수 없는 도구/);
  });

  test("get_law_article_detail은 지식베이스에 없는 이름이면 안내 메시지를 반환한다", async () => {
    const result = await executeTool(
      "get_law_article_detail",
      { referenceName: "존재하지 않는 근거" },
      { knowledgeBase: mockKnowledgeBase, retrieveFn: async () => [] }
    );
    assert.match(result, /찾을 수 없습니다/);
  });
});

describe("runReActLoop", () => {
  let originalFetch, savedAnthropicKey, savedOpenAIKey;
  before(() => {
    originalFetch = global.fetch;
    savedAnthropicKey = process.env.ANTHROPIC_API_KEY;
    savedOpenAIKey = process.env.OPENAI_API_KEY;
    process.env.ANTHROPIC_API_KEY = "test-key";
  });
  after(() => {
    global.fetch = originalFetch;
    if (savedAnthropicKey !== undefined) process.env.ANTHROPIC_API_KEY = savedAnthropicKey;
    else delete process.env.ANTHROPIC_API_KEY;
    if (savedOpenAIKey !== undefined) process.env.OPENAI_API_KEY = savedOpenAIKey;
    else delete process.env.OPENAI_API_KEY;
  });

  test("도구 호출 없이 바로 최종 답변하면 1스텝만에 종료한다", async () => {
    global.fetch = async () => ({
      ok: true,
      json: async () => ({
        content: [{ type: "text", text: '{"risk":"안전"}' }],
        stop_reason: "end_turn",
      }),
    });

    const { finalText, trace, steps } = await runReActLoop({
      systemPrompt: "test",
      initialUserMessage: "조항 내용",
      tools: buildTools(mockKnowledgeBase),
      knowledgeBase: mockKnowledgeBase,
      retrieveFn: async () => [],
    });

    assert.equal(steps, 1);
    assert.equal(finalText, '{"risk":"안전"}');
    assert.equal(trace.length, 1);
    assert.equal(trace[0].type, "final_answer");
  });

  test("도구를 한 번 호출한 뒤 최종 답변하면 trace에 action/observation이 기록된다", async () => {
    let callCount = 0;
    global.fetch = async () => {
      callCount++;
      if (callCount === 1) {
        return {
          ok: true,
          json: async () => ({
            content: [
              { type: "tool_use", id: "tool-1", name: "search_knowledge_base", input: { query: "손해배상" } },
            ],
            stop_reason: "tool_use",
          }),
        };
      }
      return {
        ok: true,
        json: async () => ({
          content: [{ type: "text", text: '{"risk":"위험"}' }],
          stop_reason: "end_turn",
        }),
      };
    };

    const { finalText, trace, steps } = await runReActLoop({
      systemPrompt: "test",
      initialUserMessage: "조항 내용",
      tools: buildTools(mockKnowledgeBase),
      knowledgeBase: mockKnowledgeBase,
      retrieveFn: async () => [{ doc: mockKnowledgeBase[0], rawScore: 0.5 }],
    });

    assert.equal(steps, 2);
    assert.equal(finalText, '{"risk":"위험"}');
    const actionEntries = trace.filter((t) => t.type === "action");
    const observationEntries = trace.filter((t) => t.type === "observation");
    assert.equal(actionEntries.length, 1);
    assert.equal(observationEntries.length, 1);
    assert.equal(actionEntries[0].tool, "search_knowledge_base");
  });

  test("최대 스텝(3회)에 도달하면 강제로 최종 답변을 받는다", async () => {
    global.fetch = async () => ({
      ok: true,
      json: async () => ({
        content: [{ type: "tool_use", id: "tool-x", name: "search_knowledge_base", input: { query: "x" } }],
        stop_reason: "tool_use",
      }),
    });

    const { steps, trace } = await runReActLoop({
      systemPrompt: "test",
      initialUserMessage: "조항 내용",
      tools: buildTools(mockKnowledgeBase),
      knowledgeBase: mockKnowledgeBase,
      retrieveFn: async () => [],
    });

    assert.equal(steps, 3);
    assert.ok(trace.some((t) => t.type === "final_answer_forced"));
  });

  test("OpenAI 프로바이더로도 도구 호출 루프가 정상 동작한다 (Claude 키 없이 OpenAI만 있는 실제 상황)", async () => {
    delete process.env.ANTHROPIC_API_KEY;
    process.env.OPENAI_API_KEY = "test-key";

    let callCount = 0;
    global.fetch = async (url) => {
      callCount++;
      if (url.includes("openai") && callCount === 1) {
        return {
          ok: true,
          json: async () => ({
            choices: [
              {
                message: {
                  role: "assistant",
                  content: null,
                  tool_calls: [
                    {
                      id: "call_1",
                      type: "function",
                      function: { name: "search_knowledge_base", arguments: '{"query":"손해배상"}' },
                    },
                  ],
                },
                finish_reason: "tool_calls",
              },
            ],
          }),
        };
      }
      if (url.includes("openai")) {
        return {
          ok: true,
          json: async () => ({
            choices: [{ message: { content: '{"risk":"위험"}' }, finish_reason: "stop" }],
          }),
        };
      }
      throw new Error("Claude가 호출되면 안 됨 (OpenAI 키만 있고 OpenAI가 1순위)");
    };

    const { finalText, trace, steps, provider } = await runReActLoop({
      systemPrompt: "test",
      initialUserMessage: "조항 내용",
      tools: buildTools(mockKnowledgeBase),
      knowledgeBase: mockKnowledgeBase,
      retrieveFn: async () => [{ doc: mockKnowledgeBase[0], rawScore: 0.5 }],
    });

    assert.equal(provider, "openai");
    assert.equal(steps, 2);
    assert.equal(finalText, '{"risk":"위험"}');
    assert.ok(trace.some((t) => t.type === "action" && t.tool === "search_knowledge_base"));
    assert.ok(trace.some((t) => t.type === "observation"));
  });
});
