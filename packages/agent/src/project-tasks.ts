import {
  AgentTaskResult,
  ERROR_CODES,
  type AgentIntent,
  type AgentRenameRequest,
  type Graph,
} from "@arch-flow/shared";
import { locateCanvasRename } from "./canvas-read.js";
import { omitCanvasSaveStatus } from "./canvas-reply.js";
import { renameCanvasNode } from "./canvas-write.js";
import {
  AgentExecutionError,
  type AgentModel,
} from "./ports.js";
import { applyGraphPatch, validateGraph } from "./state.js";
import { writesCanvas } from "./task-plan.js";

const readCandidateGraph = (
  intent: AgentIntent,
  { graph, patch }: AgentTaskResult,
  draft: Graph | null,
): Graph | null => {
  if (intent === "generate_graph" && graph?.nodes.length && !patch)
    return validateGraph(graph);
  if (intent === "edit_graph" && draft && patch && !graph)
    return applyGraphPatch(draft, patch);
  if (!writesCanvas(intent) && !graph && !patch) return null;
  throw new AgentExecutionError(
    ERROR_CODES.GRAPH_INVALID,
    "模型返回了不符合任务要求的图，草稿未更新。",
  );
};

export const executeProjectTask = async (
  model: Pick<AgentModel, "executeTask">,
  request: Parameters<AgentModel["executeTask"]>[0],
  {
    rename,
    signal,
    onTextDelta,
  }: {
    rename?: AgentRenameRequest;
    signal?: AbortSignal;
    onTextDelta?: Parameters<AgentModel["executeTask"]>[2];
  },
) => {
  signal?.throwIfAborted();
  const { task, turn } = request;
  if (task.intent === "edit_graph" && rename) {
    const binding = locateCanvasRename(rename, turn.history, turn.draftGraph);
    if (binding.status === "ready" && turn.draftGraph)
      return renameCanvasNode(turn.draftGraph, binding.node, binding.newLabel);
    throw new AgentExecutionError(
      ERROR_CODES.GRAPH_INVALID,
      `改名未执行，草稿未更新。${binding.status === "waiting_input" ? binding.question : "本轮没有可编辑的画布。"}`,
    );
  }

  const output = await model.executeTask(request, signal, onTextDelta);
  signal?.throwIfAborted();
  const result = AgentTaskResult.safeParse(output);
  if (!result.success)
    throw new AgentExecutionError(
      ERROR_CODES.AGENT_INVALID_RESULT,
      "模型返回的任务结果无法读取。",
    );
  const { text } = result.data;
  return {
    text: writesCanvas(task.intent)
      ? omitCanvasSaveStatus(text) || "架构方案已整理。"
      : text,
    nextGraph: readCandidateGraph(task.intent, result.data, turn.draftGraph),
  };
};
