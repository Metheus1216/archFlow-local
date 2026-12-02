import { GraphPatch, type Graph, type GraphNode } from "@arch-flow/shared";
import { checkCanvasRenameScope } from "./canvas-read.js";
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
