import { Inject, Injectable, type LoggerService } from "@nestjs/common";
import pino, { type Logger } from "pino";
import type { NextFunction, Request, Response } from "express";
import { getTraceId } from "../common/api-response.js";
import { OBSERVABILITY_LOGGER } from "./observability.tokens.js";

const safeLogger = pino({
  level: process.env.NODE_ENV === "test" ? "silent" : "info",
  redact: {
    paths: ["req.headers", "req.body", "err", "error", "stack"],
    remove: true,
  },
});

export type RunTelemetryIdentity = {
  runId: string;
  projectId: string;
  model: string;
  traceId: string;
};

const routeTemplate = (request: Request): string => {
  const route: unknown = request.route;
  if (typeof route !== "object" || route === null || !("path" in route))
    return "unmatched";
  const path: unknown = route.path;
  return typeof path === "string"
    ? `${request.baseUrl ?? ""}${path}`
    : "unmatched";
};

@Injectable()
export class ObservabilityService implements LoggerService {
  constructor(
    @Inject(OBSERVABILITY_LOGGER) private readonly logger: Logger = safeLogger,
  ) {}

  log = (message: unknown): void => {
    this.logger.info(this.safeMessage(message));
  };

  error = (message: unknown): void => {
    this.logger.error(this.safeMessage(message));
  };

  warn = (message: unknown): void => {
    this.logger.warn(this.safeMessage(message));
  };

  debug = (message: unknown): void => {
    this.logger.debug(this.safeMessage(message));
  };

  verbose = (message: unknown): void => {
    this.logger.trace(this.safeMessage(message));
  };

  fatal = (message: unknown): void => {
    this.logger.fatal(this.safeMessage(message));
  };

  httpRequestCompleted = (fields: {
    method: string;
    route: string;
    status: number;
    durationMs: number;
    traceId: string;
  }): void => {
    this.logger.info({ event: "http.request.completed", ...fields });
  };

  httpRequestFailed = (fields: {
    status: number;
    code: string;
    traceId: string;
  }): void => {
    this.logger.error({ event: "http.request.failed", ...fields });
  };

  runStarted = (fields: RunTelemetryIdentity & { queuedMs: number }): void => {
    this.logger.info({ event: "run.started", status: "running", ...fields });
  };

  runFirstTextDelta = (
    fields: RunTelemetryIdentity & { firstTextDeltaMs: number },
  ): void => {
    this.logger.info({ event: "run.first_text_delta", ...fields });
  };

  runFinished = (
    fields: RunTelemetryIdentity & {
      status: string;
      durationMs: number;
      errorCode?: string;
      inputTokens?: number;
      outputTokens?: number;
    },
  ): void => {
    this.logger.info({ event: "run.finished", ...fields });
  };

  runStatusChanged = (
    fields: RunTelemetryIdentity & {
      status: string;
      durationMs: number;
    },
  ): void => {
    this.logger.info({ event: "run.status_changed", ...fields });
  };

  toolCallFinished = (
    fields: RunTelemetryIdentity & { tool: string; success: boolean },
  ): void => {
    this.logger.info({
      event: "run.tool_call_finished",
      runId: fields.runId,
      projectId: fields.projectId,
      model: fields.model,
      traceId: fields.traceId,
      tool: fields.tool,
      success: fields.success,
    });
  };

  agentGraphCommitted = (fields: {
    actorId: string;
    runId: string;
    projectId: string;
    conversationId: string;
    draftVersion: number;
  }): void => {
    this.logger.info({
      event: "audit.agent_graph_committed",
      actorId: fields.actorId,
      runId: fields.runId,
      projectId: fields.projectId,
      conversationId: fields.conversationId,
      draftVersion: fields.draftVersion,
    });
  };

  sseDisconnected = (fields: {
    runId: string;
    traceId: string;
    lastEventId?: number;
  }): void => {
    this.logger.info({ event: "run.sse_disconnected", ...fields });
  };

  private safeMessage = (message: unknown): string =>
    typeof message === "string" ? message : "Nest application event";
}

export const createRequestLogger =
  (observability: ObservabilityService) =>
  (request: Request, response: Response, next: NextFunction): void => {
    const startedAt = performance.now();
    const traceId = getTraceId(request);
    let logged = false;
    const logRequest = (): void => {
      if (logged) return;
      logged = true;
      observability.httpRequestCompleted({
        method: request.method,
        route: routeTemplate(request),
        status: response.statusCode,
        durationMs: Math.max(0, Math.round(performance.now() - startedAt)),
        traceId,
      });
    };
    response.setHeader("X-Trace-Id", traceId);
    response.once("finish", logRequest);
    response.once("close", logRequest);
    next();
  };
