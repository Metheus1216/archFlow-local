import { AssetInput, type Conversation } from "@arch-flow/shared";
import type { ProjectAssetSubmission } from "@/hooks/use-project-asset";
import { layoutDraftGraph } from "./canvas-layout";

type AssetSnapshotInput = Pick<Conversation, "projectId" | "title"> &
  Pick<AssetInput, "graph" | "layout"> & { ownerId: string };

export const captureAssetSave = ({
  ownerId,
  projectId,
  title,
  graph,
  layout,
}: AssetSnapshotInput) => {
  const snapshot = structuredClone({
    graph,
    layout: layoutDraftGraph(graph, layout),
  });
  const keysByDetails = new Map<string, string>();

  return {
    initialName: title.trim(),
    prepare: (name: string, designNote?: AssetInput["designNote"]): ProjectAssetSubmission | null => {
      const input = AssetInput.safeParse({ ...snapshot, name, designNote });
      if (!input.success) return null;

      const details = JSON.stringify([input.data.name, input.data.designNote]);
      const idempotencyKey = keysByDetails.get(details) ?? crypto.randomUUID();
      keysByDetails.set(details, idempotencyKey);
      return { ownerId, projectId, idempotencyKey, input: input.data };
    },
  };
};

export type AssetSaveSnapshot = ReturnType<typeof captureAssetSave>;
