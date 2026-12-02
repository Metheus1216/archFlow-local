import {
  AgentConversationResult,
  ERROR_CODES,
  type AgentConversationInput,
} from "@arch-flow/shared";
import {
  AgentExecutionError,
  type AgentExecutionOptions,
  type AgentModel,
} from "./ports.js";

export const normalizeRequest = (input: string): string =>
  input.normalize("NFKC").toLowerCase().trim().replace(/[。.!?？]+$/u, "").trim();

export const readStandaloneReply = (input: string): string | undefined => {
  switch (normalizeRequest(input)) {
    case "你好":
    case "您好":
    case "你好呀":
      return "你好！可以聊技术问题，也可以一起梳理项目方案。";
    case "hi":
    case "hello":
    case "hey":
      return "Hi! We can talk through a technical question or work on an architecture plan.";
    case "谢谢":
    case "谢谢你":
    case "多谢":
      return "不客气！";
    case "thanks":
    case "thank you":
      return "You're welcome!";
    case "你能做什么":
    case "你可以做什么":
    case "你好,你能做什么":
    case "你好, 你能做什么":
      return "我可以回答技术问题、讨论项目选型，或者生成、修改和解释架构图。你也可以在历史消息下选择「用这张图提问」。";
    case "what can you do":
      return "I can answer technical questions, discuss design trade-offs, and generate, edit, or explain architecture diagrams.";
  }
};

export const answerConversation = async (
  model: Pick<AgentModel, "executeConversation">,
  input: AgentConversationInput,
  { signal, onTextDelta }: Pick<AgentExecutionOptions, "signal" | "onTextDelta">,
  standaloneReply?: string,
): Promise<string> => {
  let published = "";
  const emit = onTextDelta && (async (delta: string) => {
    signal?.throwIfAborted();
    await onTextDelta(delta);
    published += delta;
  });
  const output = standaloneReply === undefined
    ? await model.executeConversation(input, signal, emit)
    : { text: standaloneReply };
  signal?.throwIfAborted();
  const result = AgentConversationResult.safeParse(output);
  if (!result.success)
    throw new AgentExecutionError(
      ERROR_CODES.AGENT_INVALID_RESULT,
      "模型返回的对话内容无法读取。",
    );
  const { text } = result.data;
  if (!text.startsWith(published)) {
    await onTextDelta?.(text, true);
  } else if (text.length > published.length) {
    await onTextDelta?.(text.slice(published.length));
  }
  signal?.throwIfAborted();
  return text;
};
