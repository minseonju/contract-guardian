// 멀티 LLM 프로바이더 추상화.
// 단일 프로바이더 종속을 피하기 위해 OpenAI를 1순위로 시도하고, Claude 키가 있으면 보조로 사용한다.
// 한쪽 API의 장애·키 문제·한도 초과가 서비스 중단으로 이어지지 않도록 하는 이중화이며,
// (신경망 임베딩→TF-IDF, SQLite→JSON과 동일한 이중 안전망 패턴을 LLM 호출에도 적용)
//
// 우선순위는 PRIMARY_LLM_PROVIDER 환경변수로 바꿀 수 있다 ("openai" 기본값 | "claude").
//
// 통일된 인터페이스: callLLM({ systemPrompt, messages, tools?, maxTokens?, jsonMode? })
//   => { text, toolCalls, provider, stopReason, raw }

const ANTHROPIC_MODEL = "claude-sonnet-4-6";
const OPENAI_MODEL = "gpt-4o";

// temperature 기본 0 (판정 재현성 우선). 환경변수 LLM_TEMPERATURE로 조정 가능.
// 참고: temperature는 자율성이 아니라 무작위성을 조절한다 — 0에서도 모델은 맥락에 따라
// 도구 호출 여부를 스스로 결정하며(ReAct 자율성 보존), 같은 입력에 같은 결정을 할 뿐이다.
// 실행 간 탐색 다양성이 필요한 경우(self-consistency 다수결 체계)에만 >0이 의미를 가진다.
const DEFAULT_TEMPERATURE = process.env.LLM_TEMPERATURE !== undefined
  ? Number(process.env.LLM_TEMPERATURE)
  : 0;

async function callClaude({ systemPrompt, messages, tools, maxTokens = 1000, temperature = DEFAULT_TEMPERATURE }) {
  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) throw new Error("ANTHROPIC_API_KEY가 설정되지 않았습니다.");

  const body = {
    model: ANTHROPIC_MODEL,
    max_tokens: maxTokens,
    // 낮은 temperature로 판정 일관성을 높인다. 위험 판정 시스템은 창의성보다 재현성이
    // 중요하며, 특히 ReAct 모드는 사고→질의→관찰이 단계마다 분기하므로 변동이 증폭된다.
    temperature,
    system: systemPrompt,
    messages,
  };
  if (tools && tools.length > 0) body.tools = tools;

  const response = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-api-key": apiKey,
      "anthropic-version": "2023-06-01",
    },
    body: JSON.stringify(body),
  });

  if (!response.ok) {
    const errText = await response.text();
    throw new Error(`Claude API 오류 (status ${response.status}): ${errText}`);
  }

  const data = await response.json();
  const textBlock = (data.content || []).find((c) => c.type === "text");
  const toolUseBlocks = (data.content || []).filter((c) => c.type === "tool_use");

  return {
    provider: "claude",
    text: textBlock ? textBlock.text : "",
    toolCalls: toolUseBlocks.map((b) => ({ id: b.id, name: b.name, input: b.input })),
    stopReason: data.stop_reason,
    raw: data,
  };
}

// Claude의 messages/tools 형식을 OpenAI 형식으로 변환해서 호출한다.
// tool_calls, tool_call_id처럼 함수호출 왕복에 필요한 필드는 그대로 보존한다.
async function callOpenAI({ systemPrompt, messages, tools, maxTokens = 1000, jsonMode = false, temperature = DEFAULT_TEMPERATURE }) {
  const apiKey = process.env.OPENAI_API_KEY;
  if (!apiKey) throw new Error("OPENAI_API_KEY가 설정되지 않았습니다.");

  const openaiMessages = [
    { role: "system", content: systemPrompt },
    ...messages.map((m) => {
      const msg = { role: m.role, content: m.content };
      if (m.tool_calls) msg.tool_calls = m.tool_calls;
      if (m.tool_call_id) msg.tool_call_id = m.tool_call_id;
      return msg;
    }),
  ];

  const body = {
    model: OPENAI_MODEL,
    max_tokens: maxTokens,
    temperature, // 판정 일관성 (callClaude와 동일한 이유)
    messages: openaiMessages,
  };

  if (tools && tools.length > 0) {
    // Anthropic tool 스키마 { name, description, input_schema } → OpenAI function 스키마로 변환
    body.tools = tools.map((t) => ({
      type: "function",
      function: { name: t.name, description: t.description, parameters: t.input_schema },
    }));
  } else if (jsonMode) {
    // 도구 호출이 없는 순수 JSON 응답 요청일 때는 OpenAI의 JSON 모드를 강제해 형식 이탈을 줄인다.
    // (OpenAI 요구사항: 메시지 어딘가에 "json"이라는 단어가 포함되어 있어야 함 — 프롬프트에 이미 포함됨)
    body.response_format = { type: "json_object" };
  }

  const response = await fetch("https://api.openai.com/v1/chat/completions", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify(body),
  });

  if (!response.ok) {
    const errText = await response.text();
    throw new Error(`OpenAI API 오류 (status ${response.status}): ${errText}`);
  }

  const data = await response.json();
  const choice = data.choices?.[0];
  const toolCalls = (choice?.message?.tool_calls || []).map((tc) => ({
    id: tc.id,
    name: tc.function.name,
    input: JSON.parse(tc.function.arguments || "{}"),
  }));

  return {
    provider: "openai",
    text: choice?.message?.content || "",
    toolCalls,
    stopReason: choice?.finish_reason,
    raw: data,
  };
}

const PROVIDER_CALLERS = { claude: callClaude, openai: callOpenAI };

// 1순위 프로바이더를 시도하고, 실패하면 2순위로 자동 폴백한다.
// 기본 1순위는 OpenAI (Claude 키가 더 이상 발급되지 않는 상황을 반영).
export async function callLLM(params) {
  const primary = process.env.PRIMARY_LLM_PROVIDER === "claude" ? "claude" : "openai";
  const secondary = primary === "claude" ? "openai" : "claude";

  try {
    return await PROVIDER_CALLERS[primary](params);
  } catch (err) {
    console.warn(`[LLM 프로바이더] ${primary} 호출 실패, ${secondary}로 폴백합니다.`);
    console.warn("[LLM 프로바이더] 사유:", err.message.split("\n")[0]);
    return await PROVIDER_CALLERS[secondary](params);
  }
}

export { callClaude, callOpenAI };
