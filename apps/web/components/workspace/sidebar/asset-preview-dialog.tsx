"use client";

import dynamic from "next/dynamic";
import type { AssetBrief } from "@arch-flow/shared";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import { useProjectAsset } from "@/hooks/use-project-asset";
import { ApiError } from "@/lib/api-client";

const AssetLoading = () => (
  <p className="p-4 text-xs text-muted-foreground" role="status">
    正在加载资产…
  </p>
);

const GraphCanvas = dynamic(
  async () => (await import("../canvas/graph-canvas")).GraphCanvas,
  { ssr: false, loading: AssetLoading },
);

const AssetPreview = ({
  projectId,
  assetId,
}: {
  projectId: string;
  assetId: string;
}) => {
  const asset = useProjectAsset(projectId, assetId);
  let canvas = <AssetLoading />;

  if (asset.isError) {
    const message =
      asset.error instanceof ApiError ? asset.error.message : "暂时无法加载资产。";

    canvas = (
      <div className="flex flex-wrap items-center gap-2 p-4">
        <p role="alert" className="text-xs text-muted-foreground">
          {message}
        </p>
        <Button
          size="sm"
          variant="outline"
          disabled={asset.isFetching}
          onClick={() => void asset.refetch()}
        >
          重试
        </Button>
      </div>
    );
  } else if (asset.isSuccess) {
    const { graph, layout } = asset.data;
    canvas = graph.nodes.length ? (
      <GraphCanvas graph={graph} positions={layout} />
    ) : (
      <p className="p-4 text-xs text-muted-foreground" role="status">
        这项资产还没有架构节点。
      </p>
    );
  }

  const designNote = asset.isSuccess ? asset.data.designNote : undefined;
  return (
    <>
      <div className="relative h-[50dvh] min-h-48 shrink-0 overflow-hidden rounded-md border border-border">
        {canvas}
      </div>
      {designNote && (
        <section className="flex min-w-0 flex-col gap-2 border-t border-border pt-3">
          <h3 className="text-sm font-medium">设计说明</h3>
          <p className="wrap-anywhere whitespace-pre-wrap text-sm">{designNote.reason}</p>
          {designNote.source && (
            <dl className="flex flex-col gap-1 text-xs text-muted-foreground">
              <dt className="font-medium">出处</dt>
              <dd className="wrap-anywhere whitespace-pre-wrap">{designNote.source}</dd>
            </dl>
          )}
        </section>
      )}
    </>
  );
};

export const AssetPreviewDialog = ({
  projectId,
  asset,
}: {
  projectId: string;
  asset: AssetBrief;
}) => (
  <Dialog>
    <DialogTrigger asChild>
      <button
        type="button"
        className="flex min-w-0 flex-1 items-center self-stretch rounded-sm text-left focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
      >
        <span className="truncate">{asset.name}</span>
      </button>
    </DialogTrigger>
    <DialogContent className="max-h-[calc(100dvh-2rem)] grid-rows-[auto_minmax(0,1fr)] sm:max-w-3xl">
      <DialogHeader>
        <DialogTitle className="break-all pr-7">{asset.name}</DialogTitle>
        <DialogDescription>只读预览</DialogDescription>
      </DialogHeader>
      <div className="flex min-w-0 flex-col gap-4 overflow-y-auto">
        <AssetPreview projectId={projectId} assetId={asset.id} />
      </div>
    </DialogContent>
  </Dialog>
);
