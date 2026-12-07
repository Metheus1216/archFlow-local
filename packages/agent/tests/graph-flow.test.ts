import type {
  AgentDecision,
  AgentTask,
  AgentTurn,
  GraphPatch,
} from "@arch-flow/shared";
import { describe, expect, it, vi } from "vitest";
import { checkCanvasRenameScope } from "../src/canvas-read.js";
import {
  AgentExecutionError,
  createAgentEngine,
  isHistoricalGraphRequest,
  type AgentModel,
} from "../src/index.js";
import { applyGraphPatch } from "../src/state.js";

const draftGraph = {
  nodes: [{ id: "api", type: "service" as const, label: "应用 API" }],
  edges: [],
};

const referencedGraph = {
  messageId: "snapshot-1",
  graph: {
    nodes: [{ id: "legacy", type: "service" as const, label: "旧版 API" }],
    edges: [],
  },
};

const cachePatch: GraphPatch = {
  upsertNodes: [{ id: "cache", type: "cache", label: "Redis" }],
  removeNodeIds: [],
  upsertEdges: [{ id: "api-cache", source: "api", target: "cache" }],
  removeEdgeIds: [],
};

const turn = (input: string, changes: Partial<AgentTurn> = {}): AgentTurn => ({
  runId: "run-1",
  conversationId: "session-1",
  projectId: "project-1",
  input,
  history: [],
  draftGraph,
  draftVersion: 1,
  constraints: {},
  attachments: [],
  ...changes,
});

const planFor = (order: readonly AgentTask["intent"][]) => ({
  tasks: order.map((intent): AgentTask => ({
    intent,
    instruction: intent,
    requiresKnowledge: false,
  })),
});

const modelFor = (intents: AgentDecision["intents"], taskOrder = intents) => {
  const decision: AgentDecision = {
    intents,
    rewrittenInput: "回答关于架构图的问题",
    complexity: intents.length === 1 ? "simple" : "complex",
    question: null,
    constraintUpdates: {},
  };
  return {
    classify: vi.fn<AgentModel["classify"]>().mockResolvedValue(decision),
    resolveClarification: vi
      .fn<AgentModel["resolveClarification"]>()
      .mockResolvedValue(decision),
    plan: vi.fn<AgentModel["plan"]>().mockResolvedValue(planFor(taskOrder)),
    executeConversation: vi.fn().mockResolvedValue({ text: "Git 是分布式版本控制系统。" }),
    executeTask: vi
      .fn<AgentModel["executeTask"]>()
      .mockResolvedValue({ text: "API 负责业务逻辑。" }),
    generateExtras: vi.fn<AgentModel["generateExtras"]>(),
  };
};

it("retries a malformed generated graph once before reporting the result", async () => {
  const model = modelFor(["generate_graph"]);
  const onTaskExecuted = vi.fn();
  model.executeTask
    .mockResolvedValueOnce({ text: "缺少可解析的图", graph: "invalid graph" })
    .mockResolvedValueOnce({ text: "应用 API 已加入设计。", graph: draftGraph });

  await expect(createAgentEngine({ model }).execute(
    turn("生成架构图", { draftGraph: null, constraints: { projectGoal: "应用 API" } }),
    { onTaskExecuted },
  )).resolves.toMatchObject({ status: "succeeded", graph: draftGraph });

  expect(model.executeTask).toHaveBeenCalledTimes(2);
  expect(model.executeTask.mock.calls[1]?.[0]).toMatchObject({
    task: { intent: "generate_graph" },
    repairOutput: true,
  });
  expect(onTaskExecuted).toHaveBeenCalledExactlyOnceWith({ intent: "generate_graph" });
});

it("keeps the original failure when two graph responses cannot be parsed", async () => {
  const model = modelFor(["generate_graph"]);
  model.executeTask.mockRejectedValue(
    new AgentExecutionError("AGENT_INVALID_RESPONSE", "模型返回了不合法的 JSON。"),
  );

  await expect(createAgentEngine({ model }).execute(
    turn("生成架构图", { constraints: { projectGoal: "应用 API" } }),
  )).rejects.toMatchObject({ code: "AGENT_INVALID_RESPONSE" });

  expect(model.executeTask).toHaveBeenCalledTimes(2);
});

describe("Graph targets", () => {
  it.each(["解释第一版", "解释那张架构图的读写路径"])(
    "waits for a selected version before explaining a graph (%s)",
    async (input) => {
      const model = modelFor(["explain_graph"]);
      const engine = createAgentEngine({ model, embed: vi.fn() });
      const original = turn(input);
      const pending = await engine.execute(original);
      expect(pending).toMatchObject({ status: "waiting_input" });
      if (pending.status !== "waiting_input")
        throw new Error("expected a graph reference clarification");
      expect(pending.text).toContain("用这张图提问");
      expect(model.classify).not.toHaveBeenCalled();

      const stillPending = await engine.execute(original, {
        resume: { checkpoint: pending.checkpoint, answer: "就是那一张" },
      });
      if (stillPending.status !== "waiting_input")
        throw new Error("expected the missing reference to remain pending");
      expect(stillPending.checkpoint.attempts).toBe(2);
      expect(model.executeTask).not.toHaveBeenCalled();

      model.resolveClarification.mockResolvedValueOnce({
        ...stillPending.checkpoint.decision,
        intents: ["explain_graph"],
      });
      await expect(
        engine.execute(
          { ...original, referencedGraph },
          {
            resume: { checkpoint: stillPending.checkpoint, answer: "解释这张" },
          },
        ),
      ).resolves.toMatchObject({ status: "succeeded", graph: null });
      expect(model.executeTask).toHaveBeenCalledTimes(1);
      expect(model.executeTask.mock.calls[0]?.[0]).toMatchObject({
        task: { intent: "explain_graph" },
        turn: { draftGraph, referencedGraph },
      });
    },
  );

  it("preserves a version reference first introduced by a clarification answer", async () => {
    const model = modelFor(["explain_graph"]);
    const engine = createAgentEngine({ model });
    const original = turn("解释图", { draftGraph: null });
    const pending = await engine.execute(original);
    if (pending.status !== "waiting_input")
      throw new Error("expected an empty canvas clarification");

    const needsSelection = await engine.execute(original, {
      resume: { checkpoint: pending.checkpoint, answer: "上一版" },
    });
    if (needsSelection.status !== "waiting_input")
      throw new Error("expected a graph reference clarification");
    expect(needsSelection.text).toContain("用这张图提问");

    await expect(
      engine.execute(turn(original.input), {
        resume: { checkpoint: needsSelection.checkpoint, answer: "就是那张" },
      }),
    ).resolves.toMatchObject({ status: "waiting_input" });
    expect(model.executeTask).not.toHaveBeenCalled();
  });

  it("uses selected history for a read-only question with an empty current draft", async () => {
    const model = modelFor(["general_chat"]);
    model.classify.mockResolvedValueOnce({
      intents: ["general_chat"],
      rewrittenInput: "为什么这样设计？",
      complexity: "simple",
      question: null,
      constraintUpdates: {},
      destination: "conversation",
    });
    const result = await createAgentEngine({ model }).execute(
      turn("为什么这样设计？", { draftGraph: null, referencedGraph }),
    );

    expect(result).toMatchObject({ status: "succeeded", graph: null });
    expect(model.executeConversation).not.toHaveBeenCalled();
    expect(model.executeTask.mock.calls[0]?.[0]).toMatchObject({
      task: { intent: "explain_graph" },
      turn: { draftGraph: null, referencedGraph },
    });
  });

  it("answers an unrelated Git question with a historical graph selected", async () => {
    const model = modelFor(["general_chat"]);
    const input = "什么是 Git？";
    model.classify.mockResolvedValueOnce({
      intents: ["general_chat"],
      rewrittenInput: input,
      complexity: "simple",
      question: null,
      constraintUpdates: {},
      destination: "conversation",
    });

    const result = await createAgentEngine({ model }).execute(turn(input, { referencedGraph }));

    expect(model.executeConversation).toHaveBeenCalledTimes(1);
    expect(model.executeConversation.mock.calls[0]?.[0]).toEqual({ input, history: [] });
    expect(model.executeTask).not.toHaveBeenCalled();
    expect(result).toMatchObject({
      status: "succeeded",
      text: "Git 是分布式版本控制系统。",
      graph: null,
    });
  });

  it("preserves the original comparison when a clarification selects just one graph", async () => {
    const model = modelFor(["explain_graph"]);
    const engine = createAgentEngine({ model });
    const original = turn("第一版与当前的差别");
    const pending = await engine.execute(original);
    if (pending.status !== "waiting_input")
      throw new Error("expected a graph reference clarification");

    await expect(
      engine.execute(
        { ...original, referencedGraph },
        { resume: { checkpoint: pending.checkpoint, answer: "这张" } },
      ),
    ).rejects.toMatchObject({ code: "AGENT_GRAPH_REFERENCE_READ_ONLY" });
    expect(model.executeTask).not.toHaveBeenCalled();
  });

  it.each(["改完缓存再解释这张图", "解释当前架构图", "第一版与当前的差别"])(
    "blocks a request that conflicts with the selected reference (%s)",
    async (input) => {
      const model = modelFor(
        input.startsWith("改完")
          ? ["edit_graph", "explain_graph"]
          : ["explain_graph"],
      );
      await expect(
        createAgentEngine({ model }).execute(turn(input, { referencedGraph })),
      ).rejects.toMatchObject({
        code: "AGENT_GRAPH_REFERENCE_READ_ONLY",
        message: expect.stringContaining("移除引用"),
      });
      expect(model.plan).not.toHaveBeenCalled();
      expect(model.executeConversation).not.toHaveBeenCalled();
      expect(model.executeTask).not.toHaveBeenCalled();
    },
  );

  it.each([
    "解释上面那张图",
    "解释刚刚生成的图",
    "解释 v1",
    "请解释 v2 的系统图",
    "请帮我看看那一幅系统图",
    "Could you explain that architecture diagram?",
  ])("requires a selection for a historical graph request (%s)", (input) =>
    expect(isHistoricalGraphRequest(input)).toBe(true),
  );

  it.each([
    "再解释修改后的流程",
    "创建第一版架构图",
    "基于项目需求生成初版架构图",
    "生成架构图，然后解释刚刚生成的图",
    "如何兼容 v1 和 v2 的接口？",
    "给用 Vue v3 的订单服务画架构图",
  ])(
    "does not read a candidate or first-time graph as a stored version (%s)",
    (input) => expect(isHistoricalGraphRequest(input)).toBe(false),
  );

  it.each([
    "解释当前那张架构图的读写路径",
    "解释这张架构图",
    "生成那张架构图",
    "生成一张架构图，再解释那张架构图",
    "Explain the current architecture diagram.",
    "Explain that the architecture diagram is ready to review.",
    "Draw that architecture diagram.",
    "翻译「解释那张架构图的读写路径」",
    'Translate "Explain that architecture diagram" into Chinese.',
  ])(
    "does not mistake other uses of a graph phrase for an unresolved reference (%s)",
    (input) => expect(isHistoricalGraphRequest(input)).toBe(false),
  );
});

describe("Dependent graph tasks", () => {
  it.each([
    {
      input: "先解释当前架构图的订单链路，再添加 Redis 缓存。说明时请用修改前的节点名。",
      wrongOrder: ["edit_graph", "explain_graph"],
      correctedOrder: ["explain_graph", "edit_graph"],
      repairReason: "explain_initial",
      explanationGraphs: [["api"]],
    },
    {
      input: "添加 Redis 缓存，再解释改完的流程",
      wrongOrder: ["explain_graph", "edit_graph"],
      correctedOrder: ["edit_graph", "explain_graph"],
      repairReason: "explain_candidate",
      explanationGraphs: [["api", "cache"]],
    },
    {
      input: "新增名为 Redis 的缓存节点，只增加应用 API 到 Redis 的连线，原来的节点和连线不动，然后解释加缓存后的查询。",
      wrongOrder: ["explain_graph", "edit_graph"],
      correctedOrder: ["edit_graph", "explain_graph"],
      repairReason: "explain_candidate",
      explanationGraphs: [["api", "cache"]],
    },
    {
      input: "先解释当前架构图，再添加 Redis 缓存，不用再解释修改后的图",
      wrongOrder: ["explain_graph", "edit_graph", "explain_graph"],
      correctedOrder: ["explain_graph", "edit_graph"],
      repairReason: "explain_initial",
      explanationGraphs: [["api"]],
    },
    {
      input: "先解释当前架构图，再添加 Redis 缓存，最后解释修改后的图",
      wrongOrder: ["edit_graph", "explain_graph"],
      correctedOrder: ["explain_graph", "edit_graph", "explain_graph"],
      repairReason: "explain_initial",
      explanationGraphs: [["api"], ["api", "cache"]],
    },
  ] as const)("repairs an inverted explanation order before running any step ($repairReason)", async (sample) => {
    const model = modelFor(["edit_graph", "explain_graph"], [...sample.wrongOrder]);
    const onTextDelta = vi.fn();
    model.plan.mockImplementationOnce(async () => planFor(sample.wrongOrder));
    model.plan.mockImplementationOnce(async () => {
      expect(model.executeTask).not.toHaveBeenCalled();
      expect(onTextDelta).not.toHaveBeenCalled();
      return planFor(sample.correctedOrder);
    });
    model.executeTask.mockImplementation(async ({ turn: context, task }) =>
      task.intent === "edit_graph"
        ? { text: "增加 Redis 缓存。", patch: cachePatch }
        : { text: context.draftGraph?.nodes.map(({ label }) => label).join("、") },
    );

    const result = await createAgentEngine({ model }).execute(turn(sample.input), { onTextDelta });
    expect(model.plan).toHaveBeenCalledTimes(2);
    expect(model.plan).toHaveBeenLastCalledWith(expect.objectContaining({ repairReason: sample.repairReason }), undefined);
    expect(model.executeTask.mock.calls.map(([{ task }]) => task.intent)).toEqual(sample.correctedOrder);
    expect(model.executeTask.mock.calls.flatMap(([{ task, turn: context }]) =>
      task.intent === "explain_graph" ? [context.draftGraph?.nodes.map(({ id }) => id)] : [],
    )).toEqual(sample.explanationGraphs);
    expect(result).toMatchObject({ status: "succeeded", graph: { nodes: [{ id: "api" }, { id: "cache" }] } });
  });

  it.each([
    "先解释当前架构图，再添加 Redis 缓存",
    "请先讲讲这张图里的订单链路，再添加 Redis 缓存",
    "先解释订单链路，再只新增 Redis 缓存",
  ])("keeps the user's order when a rewrite changes it (%s)", async (input) => {
    const model = modelFor(["explain_graph", "edit_graph"]);
    model.classify.mockResolvedValue({
      intents: ["explain_graph", "edit_graph"],
      rewrittenInput: "添加 Redis 缓存，再解释改完的架构图",
      complexity: "complex",
      question: null,
      constraintUpdates: {},
    } satisfies AgentDecision);
    model.executeTask.mockResolvedValueOnce({ text: "原图由应用 API 处理业务。" });
    model.executeTask.mockResolvedValueOnce({ text: "增加 Redis 缓存。", patch: cachePatch });

    await expect(createAgentEngine({ model }).execute(turn(input))).resolves.toMatchObject({ status: "succeeded" });
    expect(model.plan).toHaveBeenCalledTimes(1);
    expect(model.plan.mock.calls[0]?.[0]).toMatchObject({
      graphExplanationOrder: { beforeFirstWrite: true, afterLastWrite: false },
    });
  });

  it("uses an explicit change of order in the user's clarification", async () => {
    const model = modelFor(["edit_graph", "explain_graph"]);
    model.classify.mockResolvedValueOnce({
      intents: ["edit_graph", "explain_graph"],
      rewrittenInput: "先解释原图，再添加 Redis 缓存",
      complexity: "complex",
      question: "需要保留这个顺序吗？",
      constraintUpdates: {},
    } satisfies AgentDecision);
    model.executeTask.mockResolvedValueOnce({ text: "增加 Redis 缓存。", patch: cachePatch });
    const engine = createAgentEngine({ model });
    const original = turn("先解释当前架构图，再添加 Redis 缓存");
    const pending = await engine.execute(original);
    if (pending.status !== "waiting_input") throw new Error("expected a clarification");
    const answer = "改成先添加 Redis 缓存，再解释改完的流程，不用解释原图。";

    await expect(engine.execute(original, {
      resume: { checkpoint: pending.checkpoint, answer },
    })).resolves.toMatchObject({ status: "succeeded" });
    expect(model.plan).toHaveBeenCalledTimes(1);
    expect(model.plan.mock.calls[0]?.[0]).toMatchObject({
      clarificationAnswer: answer,
      graphExplanationOrder: { beforeFirstWrite: false, afterLastWrite: true },
    });
    expect(model.executeTask.mock.calls[1]?.[0]).toMatchObject({
      task: { intent: "explain_graph" },
      turn: { draftGraph: { nodes: [{ id: "api" }, { id: "cache" }] } },
    });
  });

  it("repairs a plan that explains a new diagram before creating it on an empty canvas", async () => {
    const model = modelFor(["generate_graph", "explain_graph"], ["explain_graph", "generate_graph"]);
    model.plan.mockResolvedValueOnce(planFor(["explain_graph", "generate_graph"]));
    model.plan.mockResolvedValueOnce(planFor(["generate_graph", "explain_graph"]));
    model.executeTask.mockResolvedValueOnce({ text: "订单服务架构。", graph: draftGraph });

    await expect(createAgentEngine({ model }).execute(turn("生成架构图，然后解释新图的订单链路", {
      draftGraph: null,
      constraints: { projectGoal: "订单服务" },
    }))).resolves.toMatchObject({ graph: draftGraph });
    expect(model.executeTask.mock.calls.map(([{ task }]) => task.intent)).toEqual(["generate_graph", "explain_graph"]);
    expect(model.executeTask.mock.calls[1]?.[0].turn.draftGraph).toEqual(draftGraph);
  });

  it("does not explain the old draft when the plan reverses an explicit edit dependency", async () => {
    const model = modelFor(
      ["edit_graph", "explain_graph"],
      ["explain_graph", "edit_graph"],
    );

    await expect(
      createAgentEngine({ model }).execute(
        turn("添加 Redis 缓存，再解释改完的流程"),
      ),
    ).rejects.toMatchObject({ code: "AGENT_INVALID_PLAN" });
    expect(model.plan).toHaveBeenCalledTimes(2);
    expect(model.executeTask).not.toHaveBeenCalled();
  });

  it("rejects a plan that edits the candidate after the explanation", async () => {
    const model = modelFor(
      ["edit_graph", "explain_graph"],
      ["edit_graph", "explain_graph", "edit_graph"],
    );

    await expect(
      createAgentEngine({ model }).execute(
        turn("添加 Redis 缓存，再解释改完的流程"),
      ),
    ).rejects.toMatchObject({ code: "AGENT_INVALID_PLAN" });
    expect(model.executeTask).not.toHaveBeenCalled();
  });

  it.each(["task missing", "unrequested write", "low time budget"])(
    "does not repair a plan when a boundary prevents it (%s)",
    async (condition) => {
      const model = modelFor(["explain_graph", "edit_graph"]);
      const wrongOrder: AgentTask["intent"][] = condition === "task missing"
        ? ["explain_graph"]
        : condition === "unrequested write"
          ? ["edit_graph", "explain_graph", "generate_graph"]
          : ["edit_graph", "explain_graph"];
      model.plan.mockResolvedValue(planFor(wrongOrder));
      const deadlineAt = condition === "low time budget" ? Date.now() + 250 : undefined;

      await expect(createAgentEngine({ model }).execute(
        turn("先解释当前架构图，再添加 Redis 缓存"), { deadlineAt },
      )).rejects.toMatchObject({ code: "AGENT_INVALID_PLAN" });
      expect(model.plan).toHaveBeenCalledTimes(1);
      expect(model.executeTask).not.toHaveBeenCalled();
    },
  );

  it("discards a corrected plan received after cancellation", async () => {
    const controller = new AbortController();
    const reason = new DOMException("测试取消", "AbortError");
    const model = modelFor(["explain_graph", "edit_graph"], ["edit_graph", "explain_graph"]);
    model.plan.mockResolvedValueOnce(planFor(["edit_graph", "explain_graph"]));
    model.plan.mockImplementationOnce(async () => {
      controller.abort(reason);
      return planFor(["explain_graph", "edit_graph"]);
    });

    await expect(createAgentEngine({ model }).execute(turn("先解释当前架构图，再添加 Redis 缓存"), {
      signal: controller.signal,
    })).rejects.toBe(reason);
    expect(model.plan).toHaveBeenCalledTimes(2);
    expect(model.executeTask).not.toHaveBeenCalled();
  });

  it.each(["应用 API 通过 Redis 读取缓存。", "Redis 缓存商品查询。"])(
    "retries against the same candidate and reconciles streamed text (%s)",
    async (answer) => {
      const model = modelFor(["edit_graph", "explain_graph"]);
      model.executeTask.mockResolvedValueOnce({
        text: "为查询加缓存。",
        patch: cachePatch,
      });
      model.executeTask.mockImplementationOnce(
        async (_input, _signal, emit) => {
          await emit?.("应用 API ");
          throw new AgentExecutionError("AGENT_TASK_TIMEOUT", "解释步骤超时");
        },
      );
      model.executeTask.mockImplementationOnce(
        async (_input, _signal, emit) => {
          await emit?.(answer.slice(0, 4));
          await emit?.(answer.slice(4));
          return { text: answer };
        },
      );
      let visible = "";
      const onTextDelta = vi.fn((delta: string, replace?: true) => {
        visible = replace ? delta : visible + delta;
      });

      const result = await createAgentEngine({ model }).execute(
        turn("添加 Redis 缓存，然后解释改后的图"),
        { onTextDelta, deadlineAt: Date.now() + 30_000 },
      );

      expect(
        model.executeTask.mock.calls.map(([{ task }]) => task.intent),
      ).toEqual(["edit_graph", "explain_graph", "explain_graph"]);
      const firstCandidate =
        model.executeTask.mock.calls[1]?.[0].turn.draftGraph;
      expect(model.executeTask.mock.calls[2]?.[0].turn.draftGraph).toBe(
        firstCandidate,
      );
      expect(result).toMatchObject({
        status: "succeeded",
        graph: firstCandidate,
      });
      expect(visible).toBe(`为查询加缓存。\n\n${answer}`);
      expect(result.text).toBe(visible);
      expect(
        onTextDelta.mock.calls.filter(([, replace]) => replace),
      ).toHaveLength(answer.startsWith("应用 API ") ? 0 : 1);
    },
  );

  it.each(["canceled", "elapsed", "too little remaining", "second timeout"])(
    "stops at the explanation cancellation, time or attempt limit (%s)",
    async (condition) => {
      const model = modelFor(["edit_graph", "explain_graph"]);
      const controller = new AbortController();
      const cancelReason = new DOMException("用户取消", "AbortError");
      const deadlineReason = new DOMException("运行超时", "TimeoutError");
      model.executeTask.mockResolvedValueOnce({
        text: "方案变更",
        patch: cachePatch,
      });
      model.executeTask.mockImplementation(async () => {
        if (condition === "canceled") controller.abort(cancelReason);
        if (condition === "elapsed") controller.abort(deadlineReason);
        throw new DOMException("单次解释超时", "TimeoutError");
      });

      const result = createAgentEngine({ model }).execute(
        turn("添加 Redis 缓存，然后解释改后的图"),
        {
          signal: controller.signal,
          deadlineAt:
            Date.now() + (condition === "too little remaining" ? 50 : 30_000),
        },
      );

      if (condition === "canceled")
        await expect(result).rejects.toBe(cancelReason);
      else if (condition === "elapsed")
        await expect(result).rejects.toBe(deadlineReason);
      else
        await expect(result).rejects.toMatchObject({
          code: "AGENT_TASK_TIMEOUT",
          message: expect.stringContaining("解释"),
        });
      expect(model.executeTask).toHaveBeenCalledTimes(
        condition === "second timeout" ? 3 : 2,
      );
    },
  );

  it("leaves the dependent explanation incomplete when a modification patch is invalid", async () => {
    const model = modelFor(["edit_graph", "explain_graph"]);
    model.executeTask.mockResolvedValueOnce({
      text: "方案变更。",
      patch: { ...cachePatch, removeNodeIds: ["missing-node"] },
    });
    const onTextDelta = vi.fn();

    await expect(
      createAgentEngine({ model }).execute(turn("修改并解释改完的图"), {
        onTextDelta,
      }),
    ).rejects.toMatchObject({
      code: "GRAPH_INVALID",
      message: expect.stringContaining("解释未完成"),
    });
    expect(model.executeTask).toHaveBeenCalledTimes(1);
    expect(onTextDelta).not.toHaveBeenCalled();
  });
});

describe("Scoped cache addition", () => {
  const command = "新增名为 Redis 的缓存节点，只加一条从应用 API 到 Redis 的连线";
  const database = { id: "db", label: "订单库", type: "database" as const, description: "存订单" };
  const databaseEdge = { id: "api-db", source: "api", target: "db", label: "写订单" };
  const graph = {
    version: 4,
    nodes: [...draftGraph.nodes, database],
    edges: [databaseEdge],
  };
  const expected = {
    ...graph,
    nodes: [...graph.nodes, ...cachePatch.upsertNodes],
    edges: [...graph.edges, ...cachePatch.upsertEdges],
  };

  it.each([
    ["额外节点", { upsertNodes: [...cachePatch.upsertNodes, { id: "spare", label: "备用缓存", type: "cache" }] }],
    ["错误名称", { upsertNodes: [{ id: "cache", label: "查询缓存", type: "cache" }] }],
    ["错误类型", { upsertNodes: [{ id: "cache", label: "Redis", type: "database" }] }],
    ["替换旧节点的说明", { upsertNodes: [...cachePatch.upsertNodes, { ...database, description: "改用 Redis" }] }],
    ["删除已有节点及其关联边", { removeNodeIds: [database.id] }],
    ["修改已有连线", { upsertEdges: [...cachePatch.upsertEdges, { ...databaseEdge, label: "改写订单" }] }],
    ["删除已有连线", { removeEdgeIds: [databaseEdge.id] }],
    ["反向连线", { upsertEdges: [{ id: "cache-api", source: "cache", target: "api" }] }],
    ["错误起点", { upsertEdges: [{ id: "db-cache", source: "db", target: "cache" }] }],
    ["缺少连线", { upsertEdges: [] }],
    ["多一条连线", { upsertEdges: [...cachePatch.upsertEdges, { id: "cache-db", source: "cache", target: "db" }] }],
  ] satisfies [string, Partial<GraphPatch>][])("rejects a valid graph with %s before the new explanation", async (_name, changes) => {
    const model = modelFor(["edit_graph", "explain_graph"]);
    model.executeTask.mockResolvedValueOnce({ text: "已完成修改。", patch: { ...cachePatch, ...changes } });
    const onTextDelta = vi.fn();

    await expect(createAgentEngine({ model }).execute(
      turn(`${command}。原有节点和连线不变。然后解释新版。`, { draftGraph: graph }),
      { onTextDelta },
    )).rejects.toMatchObject({ code: "GRAPH_INVALID", message: expect.stringContaining("缓存") });
    expect(model.executeTask.mock.calls.map(([{ task }]) => task.intent)).toEqual(["edit_graph"]);
    expect(onTextDelta).not.toHaveBeenCalled();
  });

  it("only changes the work graph between the old and new explanations", async () => {
    const model = modelFor(["explain_graph", "edit_graph"], ["explain_graph", "edit_graph", "explain_graph"]);
    model.executeTask.mockResolvedValueOnce({ text: "应用 API 写入订单库。" })
      .mockResolvedValueOnce({ text: "新增 Redis。", patch: cachePatch })
      .mockResolvedValueOnce({ text: "应用 API 连到 Redis。" });

    const result = await createAgentEngine({ model }).execute(turn(
      `先解释当前图的订单链路，再${command}，最后解释新版。原有节点和连线不变。`,
      { draftGraph: graph },
    ));

    expect(model.executeTask.mock.calls.filter(([{ task }]) => task.intent === "explain_graph")
      .map(([{ turn: context }]) => context.draftGraph)).toEqual([graph, expected]);
    expect(result).toMatchObject({ status: "succeeded", graph: expected });
  });

  it("requires a specific source when two nodes have the requested name", async () => {
    const model = modelFor(["edit_graph"]);
    model.executeTask.mockResolvedValue({ text: "新增 Redis。", patch: cachePatch });
    const engine = createAgentEngine({ model });
    const draft = { ...graph, nodes: [...graph.nodes, { ...draftGraph.nodes[0], id: "api-other" }] };
    const original = turn(`${command}。`, { draftGraph: draft });
    const pending = await engine.execute(original);
    if (pending.status !== "waiting_input") throw new Error("expected a source clarification");

    expect(pending.text).toContain("api-other");
    expect(model.executeTask).not.toHaveBeenCalled();
    await expect(engine.execute(original, { resume: { checkpoint: pending.checkpoint, answer: "节点 ID api" } }))
      .resolves.toMatchObject({ status: "succeeded", graph: {
        ...draft,
        nodes: [...draft.nodes, ...cachePatch.upsertNodes],
        edges: expected.edges,
      } });
  });

  it("preserves the read and write order across repeated clarifications", async () => {
    const model = modelFor(["edit_graph", "explain_graph"], ["explain_graph", "edit_graph", "explain_graph"]);
    model.classify.mockResolvedValueOnce({
      intents: ["edit_graph"],
      rewrittenInput: "修改当前图",
      complexity: "simple",
      question: "具体要修改哪里？",
      constraintUpdates: {},
    });
    model.executeTask.mockResolvedValueOnce({ text: "修改前。" })
      .mockResolvedValueOnce({ text: "新增缓存。", patch: cachePatch })
      .mockResolvedValueOnce({ text: "修改后。" });
    const engine = createAgentEngine({ model });
    const original = turn("修改当前图", { draftGraph: graph });
    const pending = await engine.execute(original);
    if (pending.status !== "waiting_input") throw new Error("expected a general clarification");

    const needsSource = await engine.execute(original, {
      resume: {
        checkpoint: pending.checkpoint,
        answer: "先解读当前图，再新增名为 Redis 的缓存节点，只把 Redis 和应用 API 连起来，最后解读新版。",
      },
    });
    if (needsSource.status !== "waiting_input") throw new Error("expected a cache source clarification");
    expect(model.executeTask).not.toHaveBeenCalled();

    const checkpoint = JSON.parse(JSON.stringify(needsSource.checkpoint)) as typeof needsSource.checkpoint;
    await expect(engine.execute(original, { resume: { checkpoint, answer: command } }))
      .resolves.toMatchObject({ status: "succeeded", graph: expected });
    expect(model.executeTask.mock.calls.map(([{ task, turn: context }]) => [task.instruction, context.draftGraph]))
      .toEqual([
        ["先解读当前图", graph],
        [expect.stringContaining("节点 ID「api」"), graph],
        ["解读新版", expected],
      ]);
  });

  it("asks before modifying a freshly generated graph that lacks the named source", async () => {
    const model = modelFor(["generate_graph", "edit_graph", "explain_graph"]);
    model.executeTask.mockResolvedValueOnce({ text: "已生成图。", graph: { nodes: [database], edges: [] } });

    await expect(createAgentEngine({ model }).execute(turn(
      `为订单系统生成架构图。接着${command}，最后解读新版。`,
      { draftGraph: graph, constraints: { projectGoal: "订单系统" } },
    ))).resolves.toMatchObject({ status: "waiting_input", text: expect.stringContaining("起点") });
    expect(model.executeTask.mock.calls.map(([{ task }]) => task.intent)).toEqual(["generate_graph"]);
  });

  it("regenerates a graph with the clarified source before applying the cache", async () => {
    const model = modelFor(["generate_graph", "edit_graph", "explain_graph"]);
    const plan = planFor(["generate_graph", "edit_graph", "explain_graph"]);
    plan.tasks[0].instruction = "为用户管理系统生成架构图";
    model.plan.mockResolvedValue(plan);
    model.executeTask.mockResolvedValueOnce({ text: "初稿。", graph: { nodes: [database], edges: [] } })
      .mockResolvedValueOnce({
        text: "初稿。",
        graph: { nodes: [{ id: "stock", label: "库存服务", type: "service" }], edges: [] },
      })
      .mockResolvedValueOnce({
        text: "已新增缓存。",
        patch: { ...cachePatch, upsertEdges: [{ id: "stock-cache", source: "stock", target: "cache" }] },
      })
      .mockResolvedValueOnce({ text: "新版已连线。" });
    const engine = createAgentEngine({ model });
    const original = turn(
      "为订单系统生成架构图。然后新增名为 Redis 的缓存节点，只加一条从订单服务到 Redis 的连线，最后解释新版。",
      { draftGraph: graph, constraints: { projectGoal: "订单系统" } },
    );
    const pending = await engine.execute(original);
    if (pending.status !== "waiting_input") throw new Error("expected source clarification");

    const result = await engine.execute(original, {
      resume: { checkpoint: pending.checkpoint, answer: "库存服务" },
    });

    expect(result).toMatchObject({ status: "succeeded", graph: {
      nodes: [{ id: "stock", label: "库存服务" }, { id: "cache", label: "Redis" }],
      edges: [{ id: "stock-cache", source: "stock", target: "cache" }],
    } });
    const [firstGeneration, nextGeneration] = model.executeTask.mock.calls
      .filter(([{ task }]) => task.intent === "generate_graph");
    expect(firstGeneration?.[0].task.instruction).toContain("订单服务");
    expect(nextGeneration?.[0].task.instruction).toContain("库存服务");
    expect(nextGeneration?.[0].task.instruction).toContain("为订单系统生成架构图");
    expect(nextGeneration?.[0].task.instruction).not.toContain("用户管理系统");
  });

  it("uses the existing draft when clarification switches the cache write to the current graph", async () => {
    const model = modelFor(["generate_graph", "edit_graph"]);
    model.executeTask.mockResolvedValueOnce({ text: "初稿。", graph: { nodes: [database], edges: [] } })
      .mockResolvedValue({ text: "已新增缓存。", patch: cachePatch });
    const engine = createAgentEngine({ model });
    const original = turn(`为订单系统生成架构图。然后${command}。`, {
      draftGraph: graph,
      constraints: { projectGoal: "订单系统" },
    });
    const pending = await engine.execute(original);
    if (pending.status !== "waiting_input") throw new Error("expected source clarification");

    await expect(engine.execute(original, {
      resume: { checkpoint: pending.checkpoint, answer: `改成在当前图${command}。` },
    })).resolves.toMatchObject({ status: "succeeded", graph: expected });
    expect(model.executeTask.mock.calls.map(([{ task }]) => task.intent)).toEqual(["generate_graph", "edit_graph"]);
  });

  it.each(["original request", "clarification"])("requires the evidence from the %s after the cache source is clarified", async (origin) => {
    const model = modelFor(["edit_graph"]);
    model.executeTask.mockResolvedValue({ text: "新增 Redis。", patch: cachePatch });
    const searchKnowledge = vi.fn().mockResolvedValue([]);
    const engine = createAgentEngine({ model, searchKnowledge });
    const scopedRequest = `按《项目缓存规范》${command}。`;
    const original = turn(origin === "clarification" ? "修改当前图" : scopedRequest, {
      draftGraph: { ...graph, nodes: [...graph.nodes, { ...draftGraph.nodes[0], id: "api-other" }] },
    });
    if (origin === "clarification") model.classify.mockResolvedValueOnce({
      intents: ["edit_graph"],
      rewrittenInput: original.input,
      complexity: "simple",
      question: "具体要修改哪里？",
      constraintUpdates: {},
    });
    let pending = await engine.execute(original);
    if (origin === "clarification" && pending.status === "waiting_input")
      pending = await engine.execute(original, { resume: { checkpoint: pending.checkpoint, answer: scopedRequest } });
    if (pending.status !== "waiting_input") throw new Error("expected a source clarification");

    await expect(engine.execute(original, {
      resume: { checkpoint: pending.checkpoint, answer: "节点 ID api" },
    })).rejects.toMatchObject({ code: "AGENT_KNOWLEDGE_REQUIRED" });
    expect(searchKnowledge).toHaveBeenCalledWith(expect.objectContaining({ fileNames: ["项目缓存规范"] }), undefined);
    expect(model.executeTask).not.toHaveBeenCalled();
  });

  it.each([
    [`如果${command}，会有什么影响？`, ["general_chat"]],
    [`不要${command}。`, []],
    [`在当前图里不要${command}。`, []],
  ])("keeps the draft unchanged even if a cache discussion is classified as an edit (%s)", async (input, intents) => {
    const model = modelFor(["edit_graph"]);
    model.executeTask.mockImplementation(async ({ task }) => task.intent === "edit_graph"
      ? { text: "新增缓存。", patch: cachePatch }
      : { text: "缓存会增加数据一致性的维护成本。" });

    await expect(createAgentEngine({ model }).execute(turn(input, { draftGraph: graph })))
      .resolves.toMatchObject({ status: "succeeded", graph: null });
    expect(model.executeTask.mock.calls.map(([{ task }]) => task.intent)).toEqual(intents);
  });

  it("asks for an explicit direction when a limited request omits it", async () => {
    const model = modelFor(["edit_graph"]);
    model.executeTask.mockResolvedValue({ text: "新增 Redis。", patch: cachePatch });

    await expect(createAgentEngine({ model }).execute(turn(
      "新增名为 Redis 的缓存节点，只把 Redis 和应用 API 连起来。原有节点和连线不变。",
      { draftGraph: graph },
    ))).resolves.toMatchObject({ status: "waiting_input", text: expect.stringContaining("起点") });
    expect(model.executeTask).not.toHaveBeenCalled();
  });

  it("asks before sending a limited named-node request to the generic editor", async () => {
    const model = modelFor(["edit_graph"]);

    await expect(createAgentEngine({ model }).execute(turn(
      "请只新增名为 Redis 的缓存节点。",
      { draftGraph: graph },
    ))).resolves.toMatchObject({ status: "waiting_input", text: expect.stringContaining("起点") });
    expect(model.executeTask).not.toHaveBeenCalled();
  });

  it("scope-checks a short directed link before accepting the candidate graph", async () => {
    const model = modelFor(["edit_graph"]);
    model.executeTask.mockResolvedValueOnce({
      text: "新增缓存并重命名旧节点。",
      patch: {
        ...cachePatch,
        upsertNodes: [cachePatch.upsertNodes[0]!, { ...database, description: "被改写" }],
      },
    });

    await expect(createAgentEngine({ model }).execute(turn(
      "只新增名为 Redis 的缓存节点，从应用 API 连到 Redis。",
      { draftGraph: graph },
    ))).rejects.toMatchObject({ code: "GRAPH_INVALID" });
    expect(model.executeTask).toHaveBeenCalledTimes(1);
  });

  it("rejects additional write steps before carrying out the requested edit", async () => {
    const model = modelFor(["edit_graph", "explain_graph"], ["edit_graph", "edit_graph", "explain_graph"]);
    model.executeTask.mockResolvedValue({ text: "新增 Redis。", patch: cachePatch });

    await expect(createAgentEngine({ model }).execute(turn(`${command}，最后解释新版。`, { draftGraph: graph })))
      .rejects.toMatchObject({ code: "AGENT_INVALID_PLAN" });
    expect(model.executeTask).not.toHaveBeenCalled();
  });

  it("does not reuse a scoped cache edit after an ordinary clarification is canceled", async () => {
    const model = modelFor(["explain_graph", "edit_graph"], ["explain_graph", "edit_graph", "explain_graph"]);
    model.classify.mockResolvedValueOnce({
      intents: ["explain_graph", "edit_graph"],
      rewrittenInput: "解释当前图，再新增缓存。",
      complexity: "complex",
      question: "请确认是否按当前要求修改。",
      constraintUpdates: {},
    });
    model.executeTask.mockImplementation(async ({ task }) => task.intent === "edit_graph"
      ? { text: "新增缓存。", patch: cachePatch }
      : { text: "解读架构图。" });
    const engine = createAgentEngine({ model });
    const original = turn(
      "先解释当前图，再新增名为 Redis 的缓存节点，只加一条从应用 API 到 Redis 的连线，最后解释新版。",
      { draftGraph: graph },
    );
    const pending = await engine.execute(original);
    if (pending.status !== "waiting_input") throw new Error("expected an ordinary clarification");

    await expect(engine.execute(original, {
      resume: { checkpoint: pending.checkpoint, answer: "不用改图" },
    })).resolves.toMatchObject({ status: "succeeded", graph: null, text: expect.stringContaining("取消") });
    expect(model.executeTask).not.toHaveBeenCalled();
  });

  it("explains the unchanged draft when the user replaces a pending cache edit with a read", async () => {
    const model = modelFor(["explain_graph", "edit_graph"], ["explain_graph", "edit_graph", "explain_graph"]);
    model.classify.mockResolvedValueOnce({
      intents: ["explain_graph", "edit_graph"],
      rewrittenInput: "解释当前图，再新增缓存。",
      complexity: "complex",
      question: "请确认是否按当前要求修改。",
      constraintUpdates: {},
    });
    model.resolveClarification.mockResolvedValueOnce({
      intents: ["explain_graph"],
      rewrittenInput: "解释当前图",
      complexity: "simple",
      question: null,
      constraintUpdates: {},
    });
    model.executeTask.mockImplementation(async ({ task }) => task.intent === "edit_graph"
      ? { text: "新增缓存。", patch: cachePatch }
      : { text: "应用 API 写入订单库。" });
    const engine = createAgentEngine({ model });
    const original = turn(`先解释当前图，再${command}，最后解释新版。`, { draftGraph: graph });
    const pending = await engine.execute(original);
    if (pending.status !== "waiting_input") throw new Error("expected an ordinary clarification");

    await expect(engine.execute(original, {
      resume: { checkpoint: pending.checkpoint, answer: "不用改图，只解释当前图。" },
    })).resolves.toMatchObject({ status: "succeeded", graph: null, text: expect.stringContaining("应用 API 写入订单库") });
    expect(model.executeTask.mock.calls.map(([{ task, turn: context }]) => [task.intent, context.draftGraph]))
      .toEqual([["explain_graph", graph]]);
  });

  it("scope-checks a directly quoted cache name instead of using the generic writer", async () => {
    const model = modelFor(["edit_graph"]);
    model.executeTask.mockResolvedValue({
      text: "越界修改。",
      patch: {
        ...cachePatch,
        upsertNodes: [...cachePatch.upsertNodes, { ...database, description: "被修改" }],
      },
    });

    await expect(createAgentEngine({ model }).execute(turn(
      "只新增「Redis」缓存节点，只加一条从应用 API 到 Redis 的连线，原图其他部分保留。",
      { draftGraph: graph },
    ))).rejects.toMatchObject({ code: "GRAPH_INVALID" });
    expect(model.executeTask).toHaveBeenCalledTimes(1);
  });

});

describe("Scoped canvas rename", () => {
  const orderStore = {
    id: "orders-db",
    type: "database" as const,
    label: "订单库",
    description: "保存订单和支付状态",
  };
  const userStore = {
    id: "users-db",
    type: "database" as const,
    label: "用户库",
  };
  const orderGraph = {
    version: 3,
    nodes: [...draftGraph.nodes, orderStore, userStore],
    edges: [
      { id: "api-orders", source: "api", target: orderStore.id, label: "写订单" },
      { id: "api-users", source: "api", target: userStore.id, label: "读地址" },
    ],
  };
  const renamedGraph = {
    ...orderGraph,
    nodes: [draftGraph.nodes[0], { ...orderStore, label: "主订单库" }, userStore],
  };
  const unsafePatch: GraphPatch = {
    upsertNodes: [{ ...orderStore, label: "主订单库", description: "替换描述" }],
    removeNodeIds: [userStore.id],
    upsertEdges: [],
    removeEdgeIds: [],
  };

  it("renames only the matching node without asking the model to edit", async () => {
    const model = modelFor(["edit_graph"]);
    model.executeTask.mockResolvedValue({ text: "改图完成。", patch: unsafePatch });
    const result = await createAgentEngine({ model }).execute(
      turn("只把订单库改名为主订单库", { draftGraph: orderGraph }),
    );

    expect(result).toMatchObject({ status: "succeeded" });
    expect(result.status === "succeeded" && result.graph).toEqual(renamedGraph);
    expect(model.classify).not.toHaveBeenCalled();
    expect(model.executeTask).not.toHaveBeenCalled();
  });

  it("asks for a node ID on duplicate labels and rechecks the latest draft on resume", async () => {
    const model = modelFor(["edit_graph"]);
    model.executeTask.mockResolvedValue({ text: "改图完成。", patch: unsafePatch });
    const engine = createAgentEngine({ model });
    const duplicateGraph = {
      ...orderGraph,
      nodes: [...orderGraph.nodes.slice(0, 2), { ...userStore, label: "订单库" }],
    };
    const original = turn("把订单库改名为主订单库", { draftGraph: duplicateGraph });
    const pending = await engine.execute(original);
    if (pending.status !== "waiting_input") throw new Error("expected an ambiguous node clarification");
    expect(pending.text).toContain("节点 ID");
    expect(pending.text).toContain(orderStore.id);
    expect(pending.text).toContain(userStore.id);

    const updatedStore = { ...orderStore, description: "用户刚手动修改的描述" };
    const updatedGraph = {
      ...duplicateGraph,
      nodes: [draftGraph.nodes[0], updatedStore, duplicateGraph.nodes[2]],
    };
    const result = await engine.execute({ ...original, draftGraph: updatedGraph, draftVersion: 2 }, {
      resume: { checkpoint: pending.checkpoint, answer: "节点 orders-db" },
    });

    expect(result.status === "succeeded" && result.graph).toEqual({
      ...updatedGraph,
      nodes: [draftGraph.nodes[0], { ...updatedStore, label: "主订单库" }, duplicateGraph.nodes[2]],
    });
    expect(model.resolveClarification).not.toHaveBeenCalled();
    expect(model.executeTask).not.toHaveBeenCalled();
  });

  it("takes a missing name from the clarification and keeps the original target", async () => {
    const model = modelFor(["edit_graph"]);
    const engine = createAgentEngine({ model });
    const original = turn("把订单库改名", { draftGraph: orderGraph });
    const pending = await engine.execute(original);
    if (pending.status !== "waiting_input") throw new Error("expected a missing name clarification");
    expect(pending.text).toContain("新名称");

    const result = await engine.execute(original, {
      resume: { checkpoint: pending.checkpoint, answer: "主订单库" },
    });
    expect(result.status === "succeeded" && result.graph).toEqual(renamedGraph);
    expect(model.executeTask).not.toHaveBeenCalled();
  });

  it.each([
    "接着说。",
    "之前在考虑调整订单库和用户库的名字。",
    "我想调整归档订单库的名字。",
  ])("asks about a referent when user history does not name one matching database (%s)", async (content) => {
    const model = modelFor(["edit_graph"]);
    const original = turn("只把那个库改名为主订单库", {
      draftGraph: orderGraph,
      history: [
        { role: "user", content },
        { role: "assistant", content: "可以改订单库的名字。" },
      ],
    });
    await expect(createAgentEngine({ model }).execute(original)).resolves.toMatchObject({
      status: "waiting_input",
      text: expect.stringContaining("节点"),
    });
    expect(model.executeTask).not.toHaveBeenCalled();
  });

  it("matches a quoted referent as a literal node name", async () => {
    const model = modelFor(["edit_graph"]);
    const engine = createAgentEngine({ model });
    const input = "把「那个库」改名为主订单库";
    const history = [{ role: "user" as const, content: "我在考虑调整订单库的名字。" }];
    await expect(engine.execute(turn(input, { draftGraph: orderGraph, history })))
      .resolves.toMatchObject({ status: "waiting_input" });

    const graphWithLiteralName = {
      ...orderGraph,
      nodes: [draftGraph.nodes[0], orderStore, { ...userStore, label: "那个库" }],
    };
    const result = await engine.execute(turn(input, { draftGraph: graphWithLiteralName, history }));
    expect(result.status === "succeeded" && result.graph).toEqual({
      ...graphWithLiteralName,
      nodes: [draftGraph.nodes[0], orderStore, { ...userStore, label: "主订单库" }],
    });
  });

  it("requires a label confirmation when the old name on a specified node no longer matches", async () => {
    const model = modelFor(["edit_graph"]);
    const result = await createAgentEngine({ model }).execute(turn(
      "只把当前图中节点 orders-db 的标签从归档库改为主订单库，其他节点和连线保持原样。",
      { draftGraph: orderGraph },
    ));
    expect(result).toMatchObject({ status: "waiting_input", text: expect.stringContaining("当前名称为「订单库」") });
    expect(model.executeTask).not.toHaveBeenCalled();
  });

  it("does not send a hypothetical rename misclassified as an edit to the model writer", async () => {
    const model = modelFor(["edit_graph"]);
    model.executeTask.mockResolvedValue({ text: "改图完成。", patch: unsafePatch });
    await expect(createAgentEngine({ model }).execute(turn(
      "如果把订单库改名为主订单库，会有什么影响？",
      { draftGraph: orderGraph },
    ))).resolves.toMatchObject({ status: "waiting_input" });
    expect(model.executeTask).not.toHaveBeenCalled();
  });

  it("keeps a standalone request for an opinion about a rename read-only", async () => {
    const model = modelFor(["general_chat"]);
    const result = await createAgentEngine({ model }).execute(turn(
      "请评价一下，把订单库改名为主订单库。",
      { draftGraph: orderGraph },
    ));
    expect(result).toMatchObject({ status: "succeeded", graph: null });
    expect(model.executeTask.mock.calls.map(([{ task }]) => task.intent)).toEqual(["general_chat"]);
  });

  it("keeps ordinary graph edits available when the user asks to retain names", async () => {
    const model = modelFor(["edit_graph"]);
    model.executeTask.mockResolvedValue({ text: "增加 Redis 缓存。", patch: cachePatch });
    const result = await createAgentEngine({ model }).execute(turn(
      "给应用 API 加 Redis 缓存，保留订单库，不要改名。",
      { draftGraph: orderGraph },
    ));
    expect(result).toMatchObject({ status: "succeeded", graph: { nodes: [...orderGraph.nodes, { id: "cache" }] } });
  });

  it("requires evidence explicitly named for a rename even when the model omits lookup", async () => {
    const model = modelFor(["edit_graph"]);
    const searchKnowledge = vi.fn().mockResolvedValue([]);

    await expect(createAgentEngine({ model, searchKnowledge }).execute(turn(
      "根据《系统规范》，把订单库改名为主订单库。",
      { draftGraph: orderGraph },
    ))).rejects.toMatchObject({ code: "AGENT_KNOWLEDGE_REQUIRED" });
    expect(searchKnowledge).toHaveBeenCalledWith(expect.objectContaining({ fileNames: ["系统规范"] }), undefined);
    expect(model.executeTask).not.toHaveBeenCalled();
  });

  it("does not read a new label that contains a version name as a graph reference", async () => {
    const model = modelFor(["edit_graph"]);
    const engine = createAgentEngine({ model });
    const original = turn("把订单库改名", { draftGraph: orderGraph });
    const pending = await engine.execute(original);
    if (pending.status !== "waiting_input") throw new Error("expected a missing name clarification");

    await expect(engine.execute(original, {
      resume: { checkpoint: pending.checkpoint, answer: "第一版订单库" },
    })).resolves.toMatchObject({ status: "succeeded", graph: { nodes: [draftGraph.nodes[0], { ...orderStore, label: "第一版订单库" }, userStore] } });
  });

  it("rejects a structurally valid patch that removes adjacent graph data", () => {
    const candidate = applyGraphPatch(orderGraph, {
      ...unsafePatch,
      upsertNodes: [{ ...orderStore, label: "主订单库" }],
    });
    expect(() => checkCanvasRenameScope(orderGraph, candidate, orderStore.id, "主订单库"))
      .toThrow(expect.objectContaining({ code: "GRAPH_INVALID" }));
  });

  it("blocks a rename of a selected historical snapshot before edit dispatch", async () => {
    const model = modelFor(["general_chat"]);
    await expect(createAgentEngine({ model }).execute(
      turn("把旧版 API 改名为订单 API", { referencedGraph }),
    )).rejects.toMatchObject({ code: "AGENT_GRAPH_REFERENCE_READ_ONLY" });
    expect(model.executeTask).not.toHaveBeenCalled();
  });

  it("repairs order and binds each explanation to the graph for its step", async () => {
    const model = modelFor(["explain_graph", "edit_graph"]);
    model.classify.mockResolvedValue({
      intents: ["explain_graph", "edit_graph"],
      rewrittenInput: "把用户库改名为备用库，再解释改后的图",
      complexity: "complex",
      question: null,
      constraintUpdates: {},
    });
    model.plan.mockResolvedValueOnce(planFor(["edit_graph", "explain_graph"]));
    const correctedPlan = planFor(["explain_graph", "edit_graph", "explain_graph"]);
    correctedPlan.tasks[0].instruction = "解释旧图并提到将来的名称主订单库。";
    model.plan.mockResolvedValueOnce(correctedPlan);
    model.executeTask.mockImplementation(async ({ turn: context, task }) =>
      task.intent === "edit_graph"
        ? { text: "改图完成。", patch: unsafePatch }
        : { text: `订单写入${context.draftGraph?.nodes[1]?.label}。` },
    );
    const steps: AgentTask["intent"][] = [];
    const result = await createAgentEngine({ model }).execute(turn(
      "先解释当前图的订单链路，再只把订单库改名为主订单库，最后解释新版。",
      { draftGraph: orderGraph },
    ), { onTaskExecuted: ({ intent }) => steps.push(intent) });

    expect(steps).toEqual(["explain_graph", "edit_graph", "explain_graph"]);
    expect(model.executeTask.mock.calls.map(([{ turn: context }]) => context.draftGraph)).toEqual([
      orderGraph,
      renamedGraph,
    ]);
    expect(model.executeTask.mock.calls.map(([{ task }]) => task.instruction)).toEqual([
      "先解释当前图的订单链路",
      "解释新版",
    ]);
    expect(result.status === "succeeded" && result.graph).toEqual(renamedGraph);
    expect(result.text).toMatch(/^订单写入订单库。\n\n[\s\S]+\n\n订单写入主订单库。$/u);
  });

  it("keeps an explicit explanation when classification returns only an edit", async () => {
    const model = modelFor(["edit_graph"], ["explain_graph", "edit_graph"]);
    const steps: AgentTask["intent"][] = [];
    const result = await createAgentEngine({ model }).execute(turn(
      "先解释当前架构图的订单链路，再只把订单库改名为主订单库。",
      { draftGraph: orderGraph },
    ), { onTaskExecuted: ({ intent }) => steps.push(intent) });

    expect(steps).toEqual(["explain_graph", "edit_graph"]);
    expect(model.executeTask.mock.calls[0]?.[0].turn.draftGraph).toEqual(orderGraph);
    expect(result.status === "succeeded" && result.graph).toEqual(renamedGraph);
  });

  it("rejects a plan that repeats the authorized rename as multiple write steps", async () => {
    const model = modelFor(["explain_graph", "edit_graph"], ["explain_graph", "edit_graph", "edit_graph"]);
    model.executeTask.mockResolvedValue({ text: "改图完成。", patch: unsafePatch });
    await expect(createAgentEngine({ model }).execute(turn(
      "先解释当前图的订单链路，再只把订单库改名为主订单库。",
      { draftGraph: orderGraph },
    ))).rejects.toMatchObject({ code: "AGENT_INVALID_PLAN" });
    expect(model.executeTask).not.toHaveBeenCalled();
  });

  it("keeps a candidate generated earlier when the rename is already satisfied", async () => {
    const model = modelFor(["generate_graph", "edit_graph"]);
    model.executeTask.mockResolvedValueOnce({ text: "已整理订单架构。", graph: orderGraph });
    const result = await createAgentEngine({ model }).execute(turn(
      "先生成订单系统架构图，再把订单库改名为订单库。",
      { draftGraph: null, constraints: { projectGoal: "订单系统" } },
    ));

    expect(result.status === "succeeded" && result.graph).toEqual(orderGraph);
    expect(model.executeTask.mock.calls.map(([{ task }]) => task.intent)).toEqual(["generate_graph"]);
  });

  it("discards a generated graph when the rename target is absent in that candidate", async () => {
    const model = modelFor(["generate_graph", "edit_graph"]);
    model.executeTask.mockResolvedValueOnce({ text: "已整理订单架构。", graph: orderGraph });

    await expect(createAgentEngine({ model }).execute(turn(
      "先生成订单系统架构图，再把归档库改名为主订单库。",
      { draftGraph: null, constraints: { projectGoal: "订单系统" } },
    ))).rejects.toMatchObject({ code: "GRAPH_INVALID", message: expect.stringContaining("归档库") });
    expect(model.executeTask.mock.calls.map(([{ task }]) => task.intent)).toEqual(["generate_graph"]);
  });
});
