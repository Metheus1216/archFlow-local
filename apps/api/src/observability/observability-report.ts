import { z } from "zod";

const OBSERVABILITY_EVENT_SCHEMA = z.looseObject({
  event: z.string(),
  projectId: z.string().optional(),
  model: z.string().optional(),
  runId: z.string().optional(),
  status: z.string().optional(),
  durationMs: z.number().nonnegative().optional(),
  firstTextDeltaMs: z.number().nonnegative().optional(),
  inputTokens: z.number().nonnegative().optional(),
  outputTokens: z.number().nonnegative().optional(),
  success: z.boolean().optional(),
  tool: z.string().optional(),
});

const PRICING_SCHEMA = z.record(
  z.string(),
  z.object({
    inputUsdPerMillion: z.number().nonnegative(),
    outputUsdPerMillion: z.number().nonnegative(),
  }),
);

const percentile = (values: number[], ratio: number): number | null => {
  if (values.length === 0) return null;
  return (
    values.toSorted((left, right) => left - right)[
      Math.ceil(values.length * ratio) - 1
    ] ?? null
  );
};

export const aggregateObservabilityReport = (
  input: readonly unknown[],
  options: { projectId?: string; model?: string; pricing?: unknown } = {},
) => {
  const parsedEvents = input.flatMap((event) => {
    const parsed = OBSERVABILITY_EVENT_SCHEMA.safeParse(event);
    return parsed.success ? [parsed.data] : [];
  });
  const events = parsedEvents.filter(
    (event) =>
      (!options.projectId || event.projectId === options.projectId) &&
      (!options.model || event.model === options.model),
  );
  const finished = events.filter((event) => event.event === "run.finished");
  const durations = finished.flatMap((event) =>
    event.durationMs === undefined ? [] : [event.durationMs],
  );
  const ttft = events.flatMap((event) =>
    event.event === "run.first_text_delta" &&
    event.firstTextDeltaMs !== undefined
      ? [event.firstTextDeltaMs]
      : [],
  );
  const tools = events.filter(
    (event) =>
      event.event === "run.tool_call_finished" &&
      event.success !== undefined,
  );
  const inputTokens = finished.reduce(
    (sum, event) => sum + (event.inputTokens ?? 0),
    0,
  );
  const outputTokens = finished.reduce(
    (sum, event) => sum + (event.outputTokens ?? 0),
    0,
  );
  const pricing = PRICING_SCHEMA.catch({}).parse(options.pricing);
  const models = [
    ...new Set(
      finished
        .map(({ model }) => model)
        .filter((model): model is string => Boolean(model)),
    ),
  ];
  const missingPricing = models.filter((model) => !pricing[model]);
  const costUsd = missingPricing.length
    ? null
    : finished.reduce((sum, event) => {
        const price = event.model ? pricing[event.model] : undefined;
        if (!price) return sum;
        return (
          sum +
          ((event.inputTokens ?? 0) * price.inputUsdPerMillion +
            (event.outputTokens ?? 0) * price.outputUsdPerMillion) /
            1_000_000
        );
      }, 0);
  const failures = tools.filter(({ success }) => !success).length;
  const filteredRunIds = new Set(
    events.flatMap(({ runId }) => (runId === undefined ? [] : [runId])),
  );
  const hasFilters = Boolean(options.projectId || options.model);
  const sseDisconnectCount = parsedEvents.filter(
    (event) =>
      event.event === "run.sse_disconnected" &&
      (!hasFilters ||
        (event.runId !== undefined && filteredRunIds.has(event.runId))),
  ).length;

  return {
    filters: {
      projectId: options.projectId ?? null,
      model: options.model ?? null,
    },
    runCount: finished.length,
    runSuccessRate: finished.length
      ? finished.filter(({ status }) => status === "succeeded").length /
        finished.length
      : null,
    ttftMs: {
      sampleCount: ttft.length,
      p50: percentile(ttft, 0.5),
      p95: percentile(ttft, 0.95),
    },
    durationMs: {
      sampleCount: durations.length,
      p50: percentile(durations, 0.5),
      p95: percentile(durations, 0.95),
    },
    sseDisconnectCount,
    tokens: { input: inputTokens, output: outputTokens },
    costUsd,
    missingPricing,
    toolCalls: {
      count: tools.length,
      failures,
      failureRate: tools.length ? failures / tools.length : null,
    },
  };
};
