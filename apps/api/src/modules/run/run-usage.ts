import { Usage, type Usage as UsageValue } from "@arch-flow/shared";

export const mergeRunUsage = (
  existing: unknown,
  samples: readonly UsageValue[],
): UsageValue | null => {
  const parsedExisting = Usage.safeParse(existing);
  const model = samples[0]?.model ?? parsedExisting.data?.model;
  if (!model || samples.some((usage) => usage.model !== model)) return null;
  const values = [
    ...(parsedExisting.success && parsedExisting.data.model === model
      ? [parsedExisting.data]
      : []),
    ...samples,
  ];
  const merged = values.reduce<UsageValue>(
    (total, usage) => ({
      model,
      inputTokens: total.inputTokens + usage.inputTokens,
      outputTokens: total.outputTokens + usage.outputTokens,
      latencyMs: total.latencyMs + usage.latencyMs,
    }),
    { model, inputTokens: 0, outputTokens: 0, latencyMs: 0 },
  );
  const result = Usage.safeParse(merged);
  return result.success ? result.data : null;
};
