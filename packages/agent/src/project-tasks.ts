import {
  AgentTaskResult,
  ERROR_CODES,
  type AgentCacheAddition,
  type AgentIntent,
  type AgentRenameRequest,
  type Graph,
} from "@arch-flow/shared";
import { locateCacheSource, locateCanvasRename } from "./canvas-read.js";
import { omitCanvasSaveStatus } from "./canvas-reply.js";
import { checkCacheAddition, renameCanvasNode } from "./canvas-write.js";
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
    cacheAddition,
    signal,
    onTextDelta,
  }: {
    rename?: AgentRenameRequest;
    cacheAddition?: AgentCacheAddition;
    signal?: AbortSignal;
    onTextDelta?: Parameters<AgentModel["executeTask"]>[2];
  },
) => {
  signal?.throwIfAborted();
  const { task, turn } = request;
  const scopedCache = task.intent === "edit_graph" ? cacheAddition : undefined;
  if (task.intent === "edit_graph" && rename) {
    const binding = locateCanvasRename(rename, turn.history, turn.draftGraph);
    if (binding.status === "ready" && turn.draftGraph)
      return renameCanvasNode(turn.draftGraph, binding.node, binding.newLabel);
    throw new AgentExecutionError(
      ERROR_CODES.GRAPH_INVALID,
      `改名未执行，草稿未更新。${binding.status === "waiting_input" ? binding.question : "本轮没有可编辑的画布。"}`,
    );
  }

  const draft = turn.draftGraph;
  const source = scopedCache && draft ? locateCacheSource(draft, scopedCache) : undefined;
  if (source?.status === "waiting_input")
    throw new AgentExecutionError(ERROR_CODES.GRAPH_INVALID, source.question);
  const cacheWrite = scopedCache && draft && source?.status === "ready"
    ? { draft, label: scopedCache.label, node: source.node }
    : undefined;
  const scopedRequest = cacheWrite ? {
    ...request,
    turn: { ...turn, input: `新增名为「${cacheWrite.label}」的缓存节点，只从节点 ID「${cacheWrite.node.id}」添加一条指向该新节点的连线。` },
    decision: { ...request.decision, rewrittenInput: `新增名为「${cacheWrite.label}」的缓存节点，只从节点 ID「${cacheWrite.node.id}」添加一条指向该新节点的连线。` },
    task: {
      ...task,
      instruction: `新增一个显示名为「${cacheWrite.label}」的 cache 节点。只添加一条从节点 ID「${cacheWrite.node.id}」指向新节点的连线，保留原图的所有节点和连线。`,
    },
  } : request;
  const output = await model.executeTask(scopedRequest, signal, onTextDelta);
  signal?.throwIfAborted();
  const result = AgentTaskResult.safeParse(output);
  if (!result.success)
    throw new AgentExecutionError(
      ERROR_CODES.AGENT_INVALID_RESULT,
      "模型返回的任务结果无法读取。",
    );
  const { text } = result.data;
  const nextGraph = readCandidateGraph(task.intent, result.data, draft);
  if (cacheWrite && nextGraph) {
    checkCacheAddition(cacheWrite.draft, nextGraph, cacheWrite.node.id, cacheWrite.label);
    return {
      text: `已准备新增「${cacheWrite.label}」缓存节点，以及从「${cacheWrite.node.label}」指向它的连线。`,
      nextGraph,
    };
  }
  return {
    text: writesCanvas(task.intent)
      ? omitCanvasSaveStatus(text) || "架构方案已整理。"
      : text,
    nextGraph,
  };
};
