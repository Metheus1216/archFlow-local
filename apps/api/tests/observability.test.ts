import { EventEmitter } from "node:events";
import { Writable } from "node:stream";
import type { NextFunction, Request, Response } from "express";
import pino from "pino";
import { describe, expect, it } from "vitest";
import { getTraceId } from "../src/common/api-response.js";
import {
  ObservabilityService,
  createRequestLogger,
} from "../src/observability/observability.service.js";
import { mergeRunUsage } from "../src/modules/run/run-usage.js";
import { createExecutionTiming } from "../src/modules/run/run-observability.js";
import { aggregateObservabilityReport } from "../src/observability/observability-report.js";

const createCapture = () => {
  const lines: string[] = [];
  const destination = new Writable({
    write: (chunk, _encoding, callback) => {
      lines.push(chunk.toString());
      callback();
    },
  });
  const logger = pino({ base: undefined, timestamp: false }, destination);
  return {
    logs: () =>
      lines
        .flatMap((line) => line.trim().split("\n"))
        .filter(Boolean)
        .map((line) => JSON.parse(line) as Record<string, unknown>),
    observability: new ObservabilityService(logger),
  };
};

describe("observability", () => {
  it("aggregates filtered run, TTFT, token, priced cost and tool failure metrics", () => {
    const identity = { projectId: "project-a", model: "model-a" };
    const events = [
      { event: "run.finished", ...identity, runId: "run-1", status: "succeeded", durationMs: 200, inputTokens: 1_000_000, outputTokens: 500_000 },
      { event: "run.finished", ...identity, runId: "run-2", status: "failed", durationMs: 800, inputTokens: 100, outputTokens: 50 },
      { event: "run.finished", projectId: "project-b", model: "model-a", runId: "other", status: "succeeded", durationMs: 50 },
      { event: "run.first_text_delta", ...identity, runId: "run-1", firstTextDeltaMs: 100 },
      { event: "run.first_text_delta", ...identity, runId: "run-2", firstTextDeltaMs: 300 },
      { event: "run.tool_call_finished", ...identity, runId: "run-1", tool: "searchKnowledge", success: true },
      { event: "run.tool_call_finished", ...identity, runId: "run-2", tool: "searchKnowledge", success: false },
      { event: "run.sse_disconnected", runId: "run-1" },
      { event: "run.sse_disconnected", runId: "run-2" },
      { event: "run.sse_disconnected", runId: "other" },
      { event: "run.sse_disconnected", runId: "unknown" },
    ];

    expect(aggregateObservabilityReport(events, {
      projectId: "project-a",
      model: "model-a",
      pricing: { "model-a": { inputUsdPerMillion: 1, outputUsdPerMillion: 2 } },
    })).toMatchObject({
      runCount: 2,
      runSuccessRate: 0.5,
      ttftMs: { sampleCount: 2, p50: 100, p95: 300 },
      durationMs: { sampleCount: 2, p50: 200, p95: 800 },
      sseDisconnectCount: 2,
      tokens: { input: 1_000_100, output: 500_050 },
      costUsd: 2.0002,
      toolCalls: { count: 2, failures: 1, failureRate: 0.5 },
    });
  });

  it("reports missing latency and tool samples without treating them as zero", () => {
    expect(
      aggregateObservabilityReport(
        [
          {
            event: "run.finished",
            projectId: "project-a",
            model: "unpriced-model",
            runId: "run-1",
            status: "succeeded",
            inputTokens: 10,
            outputTokens: 5,
          },
        ],
        { projectId: "project-a", pricing: {} },
      ),
    ).toMatchObject({
      ttftMs: { sampleCount: 0, p50: null, p95: null },
      durationMs: { sampleCount: 0, p50: null, p95: null },
      sseDisconnectCount: 0,
      costUsd: null,
      missingPricing: ["unpriced-model"],
      toolCalls: { count: 0, failures: 0, failureRate: null },
    });
  });

  it("merges usage from resumed run phases for the same model", () => {
    expect(
      mergeRunUsage(
        {
          inputTokens: 10,
          outputTokens: 4,
          model: "test-model",
          latencyMs: 100,
        },
        [
          {
            inputTokens: 7,
            outputTokens: 3,
            model: "test-model",
            latencyMs: 80,
          },
          {
            inputTokens: 5,
            outputTokens: 2,
            model: "test-model",
            latencyMs: 60,
          },
        ],
      ),
    ).toEqual({
      inputTokens: 22,
      outputTokens: 9,
      model: "test-model",
      latencyMs: 240,
    });
  });

  it("starts a fresh usage aggregate when a resumed run changes model", () => {
    expect(
      mergeRunUsage(
        {
          inputTokens: 10,
          outputTokens: 4,
          model: "first-model",
          latencyMs: 100,
        },
        [
          {
            inputTokens: 7,
            outputTokens: 3,
            model: "other-model",
            latencyMs: 80,
          },
        ],
      ),
    ).toEqual({
      inputTokens: 7,
      outputTokens: 3,
      model: "other-model",
      latencyMs: 80,
    });
  });

  it("rejects mixed model samples from one execution", () => {
    expect(
      mergeRunUsage(null, [
        {
          inputTokens: 7,
          outputTokens: 3,
          model: "first-model",
          latencyMs: 80,
        },
        {
          inputTokens: 5,
          outputTokens: 2,
          model: "other-model",
          latencyMs: 60,
        },
      ]),
    ).toBeNull();
  });

  it("measures a resumed execution without counting user wait time", () => {
    let monotonicNow = 5_000;
    const timing = createExecutionTiming({
      queuedAt: "2026-12-07T09:59:59.750Z",
      wallClockNow: () => Date.parse("2026-12-07T10:00:00.000Z"),
      monotonicNow: () => monotonicNow,
    });

    monotonicNow += 125;
    expect(timing).toMatchObject({ queuedMs: 250 });
    expect(timing.elapsedMs()).toBe(125);
  });

  it("logs an HTTP request with its route template and safe fields only", () => {
    const { logs, observability } = createCapture();
    const response = new EventEmitter() as Response;
    Object.assign(response, {
      statusCode: 202,
      writableEnded: true,
      setHeader: () => response,
    });
    const request = {
      method: "POST",
      originalUrl:
        "/api/v1/conversations/secret-id/messages?access_token=secret",
      headers: { authorization: "Bearer secret" },
      body: { content: "private prompt" },
      route: { path: "/api/v1/conversations/:conversationId/messages" },
      res: response,
    } as Request;
    const traceId = getTraceId(request);

    createRequestLogger(observability)(
      request,
      response,
      (() => undefined) as NextFunction,
    );
    response.emit("finish");
    response.emit("close");

    expect(logs()).toEqual([
      expect.objectContaining({
        event: "http.request.completed",
        method: "POST",
        route: "/api/v1/conversations/:conversationId/messages",
        status: 202,
        traceId,
      }),
    ]);
    expect(logs()[0]).not.toHaveProperty("originalUrl");
    expect(logs()[0]).not.toHaveProperty("headers");
    expect(logs()[0]).not.toHaveProperty("body");
    expect(JSON.stringify(logs()[0])).not.toContain("secret");
    expect(logs()[0]?.durationMs).toEqual(expect.any(Number));
  });

  it("emits aggregate-ready run and SSE events without content or provider payloads", () => {
    const { logs, observability } = createCapture();
    const identity = {
      runId: "2a78cb26-6b32-4ee8-94e9-1eb596c86666",
      projectId: "80c76e83-d5a9-47ac-b5da-96fd710ad2da",
      model: "test-model",
      traceId: "9a89abfc-d439-4e79-a0db-664459dd0173",
    };

    observability.runStarted({ ...identity, queuedMs: 12 });
    observability.runFirstTextDelta({ ...identity, firstTextDeltaMs: 34 });
    observability.runFinished({
      ...identity,
      status: "succeeded",
      durationMs: 56,
      inputTokens: 7,
      outputTokens: 9,
    });
    const toolFields = {
      ...identity,
      tool: "searchKnowledge",
      success: false,
      query: "private-query-secret",
      providerPayload: "private-provider-payload",
    };
    observability.toolCallFinished(toolFields);
    observability.sseDisconnected({
      runId: identity.runId,
      traceId: identity.traceId,
      lastEventId: 4,
    });
    observability.error(
      new Error("provider-payload-secret"),
      "provider-stack-secret",
    );

    expect(logs().map(({ event }) => event)).toEqual([
      "run.started",
      "run.first_text_delta",
      "run.finished",
      "run.tool_call_finished",
      "run.sse_disconnected",
      undefined,
    ]);
    expect(logs()[2]).toMatchObject({
      projectId: identity.projectId,
      model: identity.model,
      status: "succeeded",
      durationMs: 56,
      inputTokens: 7,
      outputTokens: 9,
    });
    expect(logs()[3]).toEqual({
      level: 30,
      event: "run.tool_call_finished",
      runId: identity.runId,
      projectId: identity.projectId,
      model: identity.model,
      traceId: identity.traceId,
      tool: "searchKnowledge",
      success: false,
    });
    expect(JSON.stringify(logs())).not.toContain("private prompt");
    expect(JSON.stringify(logs())).not.toContain("private-query-secret");
    expect(JSON.stringify(logs())).not.toContain("private-provider-payload");
    expect(JSON.stringify(logs())).not.toContain("stack");
    expect(JSON.stringify(logs())).not.toContain("provider-payload-secret");
    expect(JSON.stringify(logs())).not.toContain("provider-stack-secret");
  });

  it("audits committed Agent graph mutations with server metadata only", () => {
    const { logs, observability } = createCapture();
    const fields = {
      actorId: "3a239e44-c80c-4703-a75e-1573bbd6385d",
      runId: "2a78cb26-6b32-4ee8-94e9-1eb596c86666",
      projectId: "80c76e83-d5a9-47ac-b5da-96fd710ad2da",
      conversationId: "27d981c4-a1f0-48a9-b9d8-b5bfd9f53fc8",
      draftVersion: 8,
      graph: { nodes: [{ label: "private-graph-secret" }] },
      text: "private-model-text",
      evidence: "private-evidence-content",
      fileName: "private-file-name.md",
      providerPayload: "private-provider-payload",
    };

    observability.agentGraphCommitted(fields);

    expect(logs()).toEqual([
      {
        level: 30,
        event: "audit.agent_graph_committed",
        actorId: fields.actorId,
        runId: fields.runId,
        projectId: fields.projectId,
        conversationId: fields.conversationId,
        draftVersion: 8,
      },
    ]);
    expect(JSON.stringify(logs())).not.toContain("private-");
  });
});
