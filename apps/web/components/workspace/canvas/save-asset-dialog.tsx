"use client";

import { useId, useRef, useState, type FormEvent } from "react";
import { AssetDesignNote, AssetInput } from "@arch-flow/shared";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import {
  useSaveProjectAsset,
  type ProjectAssetSubmission,
} from "@/hooks/use-project-asset";
import { ApiError } from "@/lib/api-client";
import type { AssetSaveSnapshot } from "./asset-save-snapshot";

type SaveAssetFormProps = {
  snapshot: AssetSaveSnapshot;
  pending: boolean;
  error: Error | null;
  onClearError: () => void;
  onClose: () => void;
  onSubmit: (submission: ProjectAssetSubmission) => void;
};

const SaveAssetForm = ({
  snapshot,
  pending,
  error,
  onClearError,
  onClose,
  onSubmit,
}: SaveAssetFormProps) => {
  const nameId = useId();
  const reasonId = useId();
  const sourceId = useId();
  const [name, setName] = useState(snapshot.initialName);
  const [reason, setReason] = useState("");
  const [source, setSource] = useState("");
  const [invalidSnapshot, setInvalidSnapshot] = useState(false);
  const nameSchema = AssetInput.shape.name;
  const reasonSchema = AssetDesignNote.shape.reason;
  const sourceSchema = AssetDesignNote.shape.source.unwrap();
  const trimmedReason = reason.trim();
  const trimmedSource = source.trim();
  const hasDesignNote = Boolean(trimmedReason || trimmedSource);
  const validName = nameSchema.safeParse(name).success;
  const validReason = !hasDesignNote || reasonSchema.safeParse(trimmedReason).success;
  const validSource = !trimmedSource || sourceSchema.safeParse(trimmedSource).success;
  const validDetails = validName && validReason && validSource;
  const problem = invalidSnapshot
    ? "这张架构图无法保存。请检查节点位置后重试。"
    : error instanceof ApiError
      ? error.message
      : error
        ? "保存失败，请重试。"
        : null;

  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!validDetails || pending) return;

    const designNote = hasDesignNote
      ? { reason: trimmedReason, source: trimmedSource || undefined }
      : undefined;
    const submission = snapshot.prepare(name, designNote);
    if (!submission) {
      setInvalidSnapshot(true);
      return;
    }
    onSubmit(submission);
  };

  return (
    <form className="flex flex-col gap-4" onSubmit={handleSubmit} aria-busy={pending}>
      <div className="flex flex-col gap-1.5">
        <label htmlFor={nameId} className="text-xs font-medium">
          资产名称
        </label>
        <Input
          id={nameId}
          value={name}
          maxLength={nameSchema.maxLength ?? undefined}
          disabled={pending}
          aria-invalid={!validName}
          aria-describedby={validName ? undefined : `${nameId}-error`}
          onChange={(event) => {
            setName(event.target.value);
            if (error) onClearError();
          }}
        />
        {!validName && (
          <p id={`${nameId}-error`} className="text-xs text-destructive">
            请输入有效的资产名称。
          </p>
        )}
      </div>
      <div className="flex flex-col gap-1.5">
        <label htmlFor={reasonId} className="text-xs font-medium">
          设计理由 <span className="text-muted-foreground">（选填）</span>
        </label>
        <textarea
          id={reasonId}
          rows={3}
          value={reason}
          placeholder="先采用单体，降低部署和维护成本"
          maxLength={reasonSchema.maxLength ?? undefined}
          disabled={pending}
          aria-required={Boolean(trimmedSource)}
          aria-invalid={!validReason}
          aria-describedby={validReason ? undefined : `${reasonId}-error`}
          className="min-h-20 w-full resize-y rounded-md border border-input bg-card px-3 py-2 text-sm text-foreground outline-none transition-colors placeholder:text-muted-foreground/70 focus:border-foreground focus:ring-1 focus:ring-foreground/15 disabled:cursor-not-allowed disabled:opacity-50"
          onChange={(event) => {
            setReason(event.target.value);
            if (error) onClearError();
          }}
        />
        {!validReason && (
          <p id={`${reasonId}-error`} className="text-xs text-destructive">
            {trimmedReason ? "请输入有效的设计理由。" : "填写出处时，请同时补上设计理由。"}
          </p>
        )}
      </div>
      <div className="flex flex-col gap-1.5">
        <label htmlFor={sourceId} className="text-xs font-medium">
          出处 <span className="text-muted-foreground">（选填）</span>
        </label>
        <Input
          id={sourceId}
          value={source}
          placeholder="评审记录、文档名称或网址"
          maxLength={sourceSchema.maxLength ?? undefined}
          disabled={pending}
          aria-invalid={!validSource}
          aria-describedby={validSource ? undefined : `${sourceId}-error`}
          onChange={(event) => {
            setSource(event.target.value);
            if (error) onClearError();
          }}
        />
        {!validSource && (
          <p id={`${sourceId}-error`} className="text-xs text-destructive">
            请输入有效的出处。
          </p>
        )}
      </div>
      {problem && (
        <p role="alert" className="text-xs text-destructive">
          {problem}
        </p>
      )}
      <DialogFooter>
        <Button variant="outline" size="sm" disabled={pending} onClick={onClose}>
          取消
        </Button>
        <Button type="submit" size="sm" disabled={!validDetails || pending}>
          {pending ? "正在保存…" : "保存资产"}
        </Button>
      </DialogFooter>
    </form>
  );
};

type SaveAssetDialogProps = {
  snapshot: AssetSaveSnapshot | null;
  onClose: () => void;
  onCloseAutoFocus: (event: Event) => void;
};

export const SaveAssetDialog = ({
  snapshot,
  onClose,
  onCloseAutoFocus,
}: SaveAssetDialogProps) => {
  const saveAsset = useSaveProjectAsset();
  const submitting = useRef(false);

  const close = () => {
    if (submitting.current) return;
    saveAsset.reset();
    onClose();
  };

  const submit = (submission: ProjectAssetSubmission) => {
    if (submitting.current) return;
    submitting.current = true;
    saveAsset.mutate(submission, {
      onSuccess: onClose,
      onSettled: () => {
        submitting.current = false;
      },
    });
  };

  return (
    <Dialog open={snapshot !== null} onOpenChange={(open) => !open && close()}>
      <DialogContent
        className="max-h-[calc(100dvh-2rem)] overflow-y-auto sm:max-w-sm"
        showCloseButton={!saveAsset.isPending}
        onCloseAutoFocus={onCloseAutoFocus}
      >
        <DialogHeader>
          <DialogTitle>保存为项目资产</DialogTitle>
          <DialogDescription>保存当前架构图和节点位置。</DialogDescription>
        </DialogHeader>
        {snapshot && (
          <SaveAssetForm
            snapshot={snapshot}
            pending={saveAsset.isPending}
            error={saveAsset.error}
            onClearError={saveAsset.reset}
            onClose={close}
            onSubmit={submit}
          />
        )}
      </DialogContent>
    </Dialog>
  );
};
