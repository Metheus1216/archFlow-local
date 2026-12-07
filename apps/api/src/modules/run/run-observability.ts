type ExecutionTimingOptions = {
  queuedAt: string;
  wallClockNow?: () => number;
  monotonicNow?: () => number;
};

export const createExecutionTiming = ({
  queuedAt,
  wallClockNow = Date.now,
  monotonicNow = performance.now.bind(performance),
}: ExecutionTimingOptions) => {
  const startedAt = monotonicNow();
  return {
    queuedMs: Math.max(0, wallClockNow() - Date.parse(queuedAt)),
    elapsedMs: () => Math.max(0, Math.round(monotonicNow() - startedAt)),
  };
};
