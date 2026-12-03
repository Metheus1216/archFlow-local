import { isDeepStrictEqual } from "node:util";
import { ERROR_CODES, GraphPatch, type Graph, type GraphNode } from "@arch-flow/shared";
import { checkCanvasRenameScope } from "./canvas-read.js";
import { AgentExecutionError } from "./ports.js";
import { applyGraphPatch } from "./state.js";

const buildNodeRenamePatch = (node: GraphNode, newLabel: string): GraphPatch =>
  GraphPatch.parse({
    upsertNodes: [{ ...node, label: newLabel }],
    removeNodeIds: [],
    upsertEdges: [],
    removeEdgeIds: [],
  });

export const renameCanvasNode = (graph: Graph, node: GraphNode, newLabel: string) => {
  if (node.label === newLabel)
    return { text: `「${node.label}」已经是所需名称。`, nextGraph: null };

  const candidate = applyGraphPatch(graph, buildNodeRenamePatch(node, newLabel));
  checkCanvasRenameScope(graph, candidate, node.id, newLabel);
  return {
    text: `已准备将「${node.label}」改名为「${newLabel}」。`,
    nextGraph: candidate,
  };
};

export const checkCacheAddition = (before: Graph, after: Graph, sourceId: string, label: string) => {
  const previousNodeIds = new Set(before.nodes.map(({ id }) => id));
  const previousEdgeIds = new Set(before.edges.map(({ id }) => id));
  const [cache, extraNode] = after.nodes.filter(({ id }) => !previousNodeIds.has(id));
  const [link, extraLink] = after.edges.filter(({ id }) => !previousEdgeIds.has(id));
  const preserved = {
    ...after,
    nodes: after.nodes.filter(({ id }) => previousNodeIds.has(id)),
    edges: after.edges.filter(({ id }) => previousEdgeIds.has(id)),
  };
  if (
    cache?.type !== "cache" || cache.label !== label || extraNode ||
    link?.source !== sourceId || link.target !== cache.id || extraLink ||
    !isDeepStrictEqual(preserved, before)
  ) throw new AgentExecutionError(
    ERROR_CODES.GRAPH_INVALID,
    `候选图超出改动范围，草稿未更新。请重试，只新增「${label}」缓存节点和一条指向它的连线。`,
  );
};
