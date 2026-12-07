import { MessageEntity, RunEntity } from "@arch-flow/db";
import { ERROR_CODES, MessageMetadata, type RunError } from "@arch-flow/shared";
import type { EntityManager } from "typeorm";
import { RESULT_FRAME_LIMIT } from "./run-events.js";
import { RunMetadata, getRunMessages } from "./run-store.js";

export type TerminalRunStatus = "succeeded" | "failed" | "canceled";

const hasExpired = (expiresAt?: string) =>
  !!expiresAt && Date.parse(expiresAt) <= Date.now();

export const finishRun = async (
  manager: EntityManager,
  run: RunEntity,
  status: TerminalRunStatus,
  eventSequence = 0,
  error?: RunError,
) => {
  const metadata = RunMetadata.parse(run.metadata ?? {});
  if (run.status === "waiting_input") {
    const { assistant } = await getRunMessages(manager, run);
    const messageMetadata = MessageMetadata.parse(assistant.metadata ?? {});
    if (messageMetadata.card?.status === "pending") {
      messageMetadata.card.status = hasExpired(metadata.interrupt?.expiresAt)
        ? "expired"
        : "ignored";
      await manager.update(MessageEntity, assistant.id, {
        metadata: messageMetadata,
      });
    }
  }

  delete metadata.checkpoint;
  delete metadata.interrupt;
  delete metadata.lease;
  delete metadata.response;
  metadata.streamSequence = Math.max(
    metadata.streamSequence,
    eventSequence + RESULT_FRAME_LIMIT,
  );
  Object.assign(run, {
    status,
    metadata,
    finishReason: status === "succeeded" ? "stop" : status === "failed" ? "error" : "canceled",
    errorCode: error?.code ?? null,
    errorMessage: error?.message ?? null,
    finishedAt: new Date(),
  });
  await manager.save(RunEntity, run);
};

export const expireRun = async (
  manager: EntityManager,
  run: RunEntity,
  eventSequence?: number,
): Promise<boolean> => {
  const metadata = RunMetadata.parse(run.metadata ?? {});
  if (
    run.status === "running" &&
    (!metadata.lease || hasExpired(metadata.lease.expiresAt))
  ) {
    await finishRun(manager, run, "failed", eventSequence, {
      code: ERROR_CODES.RUN_NOT_RESUMABLE,
      message: "运行超时，请重新发起请求",
    });
    return true;
  }
  if (
    run.status === "waiting_input" &&
    hasExpired(metadata.interrupt?.expiresAt)
  ) {
    await finishRun(manager, run, "canceled", eventSequence);
    return true;
  }
  return false;
};
