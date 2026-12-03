import { isDeepStrictEqual } from "node:util";
import {
  ERROR_CODES,
  GraphNode,
  type AgentCacheAddition,
  type AgentCheckpoint,
  type AgentRenameRequest,
  type AgentTurn,
  type Graph,
} from "@arch-flow/shared";
import { AgentExecutionError } from "./ports.js";
import { CACHE_ADDITION_QUESTION } from "./cache-addition-request.js";

export const readCanvas = ({ referencedGraph, draftGraph }: AgentTurn) =>
  referencedGraph?.graph ?? draftGraph;

export const locateCacheSource = (graph: Graph, { label, source, sourceById }: AgentCacheAddition) => {
  if (graph.nodes.some((node) => node.label === label))
    return {
      status: "waiting_input",
      answerKind: "command",
      question: `画布已有名为「${label}」的节点。请为新增缓存指定另一个名称，并说明连线起点。${CACHE_ADDITION_QUESTION}`,
    } as const;

  const matches = graph.nodes.filter(({ id, label }) =>
    (sourceById !== false && id === source) || (sourceById !== true && label === source),
  );
  const [node] = matches;
  if (matches.length === 1 && node) return { status: "ready", node } as const;

  const candidates = matches.slice(0, 3).map(({ id }) => id).join("、");
  const question = candidates
    ? `连线起点「${source}」对应多个节点（${candidates}）。请回复要使用的节点 ID。`
    : `当前画布找不到连线起点「${source}」。请回复现有节点的名称或 ID。`;
  return { status: "waiting_input", answerKind: "source", question } as const;
};

type RenameAnswerKind = NonNullable<NonNullable<AgentCheckpoint["rename"]>["answerKind"]>;

const ask = (question: string, answerKind: RenameAnswerKind) =>
  ({ status: "waiting_input", question, answerKind }) as const;

const INDIRECTIONS = /^(?:(?:这|那)(?:一)?个(?:节点|数据库|库|组件)|它)$/u;
const COMMAND_QUESTION = "请用一句话给出要修改的节点和新名称，例如「把订单库改名为主订单库」。";

const explicitMention = (content: string, value: string) => {
  const literal = value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
  const listConnector = "和|与|及|以及|或|或者|跟";
  const before = `(?:^|[\\s，,。；;：:、（(「『“"\x60]|考虑|调整|修改|讨论|关于|提到|选中|节点(?:\\s+ID)?|把|将|给|${listConnector})\\s*`;
  const after = `(?=$|[\\s，,。；;：:、）)」』”"\x60！!？?]|的|改名|重命名|节点|${listConnector})`;
  return new RegExp(`${before}${literal}${after}`, "u").test(content);
};

const resolveCanvasNode = (
  graph: Graph,
  target: string,
  byId: boolean | undefined,
  history: AgentTurn["history"],
) => {
  if (byId === undefined && INDIRECTIONS.test(target)) {
    const previous = history.findLast(({ role }) => role === "user");
    const mentions = previous
      ? graph.nodes.filter(({ id, label, type }) =>
          (!target.endsWith("库") || type === "database") &&
          (explicitMention(previous.content, label) || explicitMention(previous.content, id)),
        )
      : [];
    return mentions;
  }
  return graph.nodes.filter(({ id, label }) =>
    (byId !== false && id === target) || (byId !== true && label === target),
  );
};

export const locateCanvasRename = (
  request: AgentRenameRequest,
  history: AgentTurn["history"],
  graph: Graph | null | undefined,
) => {
  const { target, byId, expectedLabel, newLabel } = request;
  if (!target && !newLabel) return ask(COMMAND_QUESTION, "command");
  const name = GraphNode.shape.label.safeParse(newLabel);
  if (!name.success) {
    return ask(
      newLabel ? "这个新名称不符合画布要求，请回复一个更短的节点名称。" : "请回复节点的新名称。",
      "name",
    );
  }
  if (!target)
    return ask("要改名的是哪个节点？请回复节点名称或节点 ID。", "target");
  if (graph === undefined) return { status: "deferred" } as const;

  const matches = graph ? resolveCanvasNode(graph, target, byId, history) : [];
  const [node] = matches;
  if (!node)
    return ask(`当前画布无法定位「${target.slice(0, 120)}」。请回复节点名称或节点 ID。`, "target");
  if (matches.length > 1) {
    const ids = matches.slice(0, 3).map(({ id }) => id).join("、");
    const suffix = matches.length > 3 ? "等" : "";
    return ask(`「${target.slice(0, 120)}」对应多个节点（${ids}${suffix}），请回复要改名的节点 ID。`, "target");
  }
  if (expectedLabel !== undefined && node.label !== expectedLabel)
    return ask(`节点 ${node.id} 当前名称为「${node.label}」。${COMMAND_QUESTION}`, "command");
  return { status: "ready", node, newLabel: name.data } as const;
};

export const checkCanvasRenameScope = (
  before: Graph,
  after: Graph,
  nodeId: string,
  newLabel: string,
) => {
  const expected = {
    ...before,
    nodes: before.nodes.map((node) => node.id === nodeId ? { ...node, label: newLabel } : node),
  };
  if (!before.nodes.some(({ id }) => id === nodeId) || !isDeepStrictEqual(after, expected))
    throw new AgentExecutionError(
      ERROR_CODES.GRAPH_INVALID,
      "候选图超出单个节点改名的范围，草稿未更新。",
    );
};
