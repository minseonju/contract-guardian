// ReAct(Reasoning + Acting) 스타일 Agent.
// 기존 방식(단일 RAG 호출: 미리 검색한 근거를 한 번에 컨텍스트에 넣고 끝)과 달리,
// LLM이 스스로 "이 정보로는 부족하니 추가로 무엇을 찾아봐야겠다"고 판단하면
// 실제로 도구를 호출(Action)하고 결과를 관찰(Observation)한 뒤 다시 추론하는 루프를 돈다.
//
// 지금까지 검증된 하이브리드 검색(retrieve)은 그대로 "1차 컨텍스트"로 유지하고,
// 그 위에 "필요하면 더 찾아볼 수 있는 도구"를 얹는 방식이라 기존 파이프라인을 훼손하지 않는다.
//
// llmProvider.js의 callLLM(멀티 프로바이더)을 사용하므로 Claude/OpenAI 어느 쪽으로도 동작하며,
// 두 프로바이더의 도구 호출 메시지 포맷이 서로 달라 provider별로 분기 처리한다.

import { callLLM } from "./llmProvider.js";
import { searchByReference } from "../services/lawApi.js";

const MAX_REACT_STEPS = 3; // 무한 루프 방지 (비용 통제)

// LLM에게 제공할 도구 목록 (Anthropic tool_use 스키마 기준으로 정의하며,
// llmProvider.js의 callOpenAI가 호출 시점에 OpenAI function 스키마로 자동 변환한다)
export function buildTools(knowledgeBase) {
  return [
    {
      name: "search_knowledge_base",
      description:
        "사내기준/법령/판례 지식베이스에서 특정 키워드로 추가 검색한다. 처음 제공된 참고자료로 판단이 어려울 때, 다른 키워드로 재검색하고 싶을 때 사용하라.",
      input_schema: {
        type: "object",
        properties: {
          query: { type: "string", description: "검색할 키워드나 문구" },
        },
        required: ["query"],
      },
    },
    {
      name: "get_law_article_detail",
      description:
        "특정 법령명과 관련 키워드로 국가법령정보센터에서 실제 조문을 조회한다. 이미 검색된 근거 중 법령 출처가 있고, 그 법령의 구체적인 조문 내용을 직접 확인하고 싶을 때 사용하라.",
      input_schema: {
        type: "object",
        properties: {
          referenceName: { type: "string", description: "지식베이스 근거 이름 (예: '하도급법 대금지급 규정')" },
        },
        required: ["referenceName"],
      },
    },
  ];
}

// 도구 호출을 실제로 실행한다.
export async function executeTool(toolName, toolInput, { knowledgeBase, retrieveFn }) {
  if (toolName === "search_knowledge_base") {
    const matched = await retrieveFn(toolInput.query, null); // 계약유형 무관하게 재검색
    const top3 = matched.slice(0, 3);
    return top3
      .map((m) => `[${m.doc.source}: ${m.doc.name}] ${m.doc.summary}`)
      .join("\n");
  }

  if (toolName === "get_law_article_detail") {
    const doc = knowledgeBase.find((d) => d.name === toolInput.referenceName);
    if (!doc) return `근거 '${toolInput.referenceName}'를 지식베이스에서 찾을 수 없습니다.`;
    const result = await searchByReference(doc);
    if (result.skipped) return `조회 생략됨: ${result.reason}`;
    if (result.type === "법령" && result.relevantArticles?.length > 0) {
      return result.relevantArticles
        .map((a) => `제${a.number}조${a.title ? `(${a.title})` : ""}: ${a.text}`)
        .join("\n");
    }
    if (result.type === "판례" && result.caseBody?.headnote) {
      return `[판시사항] ${result.caseBody.headnote}`;
    }
    return `${result.name}: 상세 조문/판시사항을 찾지 못했습니다.`;
  }

  return `알 수 없는 도구: ${toolName}`;
}

// 도구 호출 후 대화 기록에 추가할 메시지를 프로바이더별 포맷으로 구성한다.
// (Claude: content 블록 배열 + tool_result 블록 / OpenAI: tool_calls 필드 + role:"tool" 메시지)
function appendToolRoundTrip(messages, result, toolObservations) {
  if (result.provider === "claude") {
    messages.push({ role: "assistant", content: result.raw.content });
    messages.push({
      role: "user",
      content: toolObservations.map((o) => ({
        type: "tool_result",
        tool_use_id: o.id,
        content: o.observation,
      })),
    });
  } else {
    // openai
    const assistantMessage = result.raw.choices[0].message;
    messages.push({
      role: "assistant",
      content: assistantMessage.content,
      tool_calls: assistantMessage.tool_calls,
    });
    for (const o of toolObservations) {
      messages.push({ role: "tool", tool_call_id: o.id, content: o.observation });
    }
  }
}

// ReAct 루프: LLM이 도구 호출을 요청하면 실행하고 결과를 다시 전달하는 것을 반복한다.
export async function runReActLoop({ systemPrompt, initialUserMessage, tools, knowledgeBase, retrieveFn }) {
  const messages = [{ role: "user", content: initialUserMessage }];
  const trace = []; // 디버깅/투명성을 위한 사고 과정 기록 (Thought-Action-Observation)
  let lastProvider = null;

  for (let step = 0; step < MAX_REACT_STEPS; step++) {
    const result = await callLLM({ systemPrompt, messages, tools, maxTokens: 1200 });
    lastProvider = result.provider;

    if (result.toolCalls.length === 0) {
      // 더 이상 도구 호출이 없으면 최종 답변으로 간주하고 루프 종료
      trace.push({ step, type: "final_answer", text: result.text, provider: result.provider });
      return { finalText: result.text, trace, steps: step + 1, provider: result.provider };
    }

    // 각 도구 호출을 실행하고 결과(Observation)를 기록한다.
    const toolObservations = [];
    for (const call of result.toolCalls) {
      trace.push({ step, type: "action", tool: call.name, input: call.input, provider: result.provider });
      const observation = await executeTool(call.name, call.input, { knowledgeBase, retrieveFn });
      trace.push({ step, type: "observation", tool: call.name, result: observation });
      toolObservations.push({ id: call.id, observation });
    }

    appendToolRoundTrip(messages, result, toolObservations);
  }

  // 최대 스텝 도달 시, 마지막으로 한 번 더 호출해 최종 답변을 강제로 받는다 (도구 없이)
  const finalResult = await callLLM({ systemPrompt, messages, maxTokens: 1200, jsonMode: true });
  trace.push({ step: MAX_REACT_STEPS, type: "final_answer_forced", text: finalResult.text, provider: finalResult.provider });
  return { finalText: finalResult.text, trace, steps: MAX_REACT_STEPS, provider: finalResult.provider };
}
