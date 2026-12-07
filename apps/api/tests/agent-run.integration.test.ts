import "reflect-metadata";
import { randomUUID } from "node:crypto";
import {
  AGENT_PROMPT_VERSION,
  createAgentEngine,
  type AgentModel,
} from "@arch-flow/agent";
import {
  AgentStateEntity,
  ConversationEntity,
  createDataSource,
  DocumentChunkEntity,
  KnowledgeFileEntity,
  MessageEntity,
  ProjectEntity,
  RunEntity,
  UserEntity,
} from "@arch-flow/db";
import {
  SSE_DONE,
  type AgentTurnResult,
  type DraftLayout,
  type Graph,
  type GraphPatch,
} from "@arch-flow/shared";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { AgentRunService } from "../src/modules/run/agent-run.service.js";
import { createKnowledgeSearch } from "../src/modules/run/knowledge-search.js";
import { RunEvents } from "../src/modules/run/run-events.js";
import { RunMetadata } from "../src/modules/run/run-store.js";

const testUrl = process.env.ARCHFLOW_TEST_DATABASE_URL;

describe.runIf(Boolean(testUrl))("Agent runtime with PostgreSQL", () => {
  const dataSource = createDataSource(
    testUrl ?? "postgres://localhost/archflow_unused",
  );

  beforeAll(async () => {
    await dataSource.initialize();
    await dataSource.runMigrations();
  }, 20_000);

  afterAll(async () => {
    if (dataSource.isInitialized) await dataSource.destroy();
  });

  const createConversation = async () => {
    const owner = await dataSource.getRepository(UserEntity).save({
      email: `${randomUUID()}@archflow.test`,
      username: "tester",
      passwordHash: "fixture",
    });
    const project = await dataSource
      .getRepository(ProjectEntity)
      .save({ userId: owner.id, projectName: "测试项目" });
    const conversation = await dataSource
      .getRepository(ConversationEntity)
      .save({ projectId: project.id });
    return { owner, project, conversation };
  };

  const createService = (result: AgentTurnResult) => {
    const execute = vi
      .fn<ReturnType<typeof createAgentEngine>["execute"]>()
      .mockResolvedValue(result);
    const generateExtras = vi
      .fn<ReturnType<typeof createAgentEngine>["generateExtras"]>()
      .mockResolvedValue({ title: null, suggestedQuestions: [] });
    return {
      service: new AgentRunService({ dataSource }, { execute, generateExtras }),
      execute,
      generateExtras,
    };
  };

  const graph: Graph = {
    nodes: [{ id: "web", label: "应用", type: "client" }],
    edges: [],
  };

  const orderDatabase = {
    id: "orders-db",
    label: "订单库",
    type: "database" as const,
    description: "保存订单及支付状态",
  };
  const initialGraph: Graph = {
    version: 7,
    nodes: [
      {
        id: "api",
        label: "订单服务",
        type: "service",
        description: "处理订单请求",
      },
      orderDatabase,
      {
        id: "users-db",
        label: "用户库",
        type: "database",
        description: "保存收货地址",
      },
    ],
    edges: [
      {
        id: "api-orders",
        source: "api",
        target: "orders-db",
        label: "写入订单",
      },
      { id: "api-users", source: "api", target: "users-db", label: "查询地址" },
    ],
  };
  const renamedGraph: Graph = {
    ...initialGraph,
    nodes: initialGraph.nodes.map((node) =>
      node.id === orderDatabase.id ? { ...node, label: "主订单库" } : node,
    ),
  };
  const layout: DraftLayout = [
    { nodeId: "api", x: 12, y: 48 },
    { nodeId: "orders-db", x: 128, y: 48 },
    { nodeId: "users-db", x: 128, y: 160 },
  ];
  const BACKUP_QUESTION = "如何备份订单库？";
  const ADD_CACHE_REQUEST =
    "新增名为 Redis 的缓存节点，只加一条从订单服务到 Redis 的连线。原有节点和连线不变。";
  const cacheNode = {
    id: "redis-cache",
    type: "cache" as const,
    label: "Redis",
  };
  const cacheEdge = {
    id: "orders-service-redis",
    source: "api",
    target: cacheNode.id,
  };
  const cachePatch: GraphPatch = {
    upsertNodes: [cacheNode],
    removeNodeIds: [],
    upsertEdges: [cacheEdge],
    removeEdgeIds: [],
  };

  const seedDraft = async (draftGraph: Graph) => {
    const fixture = await createConversation();
    const conversations = dataSource.getRepository(ConversationEntity);
    const id = fixture.conversation.id;
    await conversations.update(id, {
      currentDraftGraph: draftGraph,
      currentDraftLayout: layout,
      draftVersion: 4,
    });
    const readDraft = async () => {
      const { draftVersion, currentDraftGraph, currentDraftLayout } =
        await conversations.findOneByOrFail({ id });
      return {
        draftVersion,
        graph: currentDraftGraph,
        layout: currentDraftLayout,
      };
    };
    return { ...fixture, readDraft };
  };

  const createGraphEditService = (patch: GraphPatch) => {
    const model = {
      classify: async ({ input }) => ({
        intents: ["edit_graph"],
        rewrittenInput: input,
        complexity: "simple",
        question: null,
        constraintUpdates: {},
      }),
      resolveClarification: vi.fn<AgentModel["resolveClarification"]>(),
      plan: vi.fn<AgentModel["plan"]>(),
      executeConversation: vi.fn<AgentModel["executeConversation"]>(),
      executeTask: vi.fn<AgentModel["executeTask"]>().mockResolvedValue({
        text: "已调整画布结构。",
        patch,
      }),
      generateExtras: async () => ({
        title: null,
        suggestedQuestions: [BACKUP_QUESTION],
      }),
    } satisfies AgentModel;
    const engine = createAgentEngine({ model });
    const executeTurn = engine.execute;
    const execute = vi.spyOn(engine, "execute");
    return {
      service: new AgentRunService({ dataSource }, engine),
      engine,
      execute,
      executeTurn,
      executeTask: model.executeTask,
    };
  };

  const createRenameService = () =>
    createGraphEditService({
      upsertNodes: [
        { ...orderDatabase, label: "主订单库", description: "即将迁移" },
      ],
      removeNodeIds: ["users-db"],
      upsertEdges: [],
      removeEdgeIds: [],
    });

  const executeWithStream = async (
    service: AgentRunService,
    ownerId: string,
    runId: string,
  ) => {
    const snapshot = await service.snapshot(ownerId, runId);
    const events: ReturnType<RunEvents["subscribe"]>["backlog"] = [];
    const subscription = service.events.subscribe(
      snapshot,
      randomUUID(),
      undefined,
      (event) => events.push(event),
    );
    try {
      await service.execute(ownerId, runId);
      return events;
    } finally {
      subscription.unsubscribe();
    }
  };

  const waitForEditExtras = async (
    service: AgentRunService,
    ownerId: string,
    runId: string,
  ) => {
    await vi.waitFor(async () => {
      const { message } = await service.snapshot(ownerId, runId);
      expect(message.metadata?.suggestedQuestions).toEqual([BACKUP_QUESTION]);
    });
  };

  it("persists a standalone conversation reply without changing concurrent project state", async () => {
    const { owner, conversation } = await createConversation();
    const initialConstraints = {
      projectGoal: "已有项目目标",
      deployment: "私有云",
    };
    const concurrentConstraints = {
      ...initialConstraints,
      deployment: "混合云",
    };
    const state = await dataSource.getRepository(AgentStateEntity).save({
      conversationId: conversation.id,
      currentStep: "succeeded",
      version: 3,
      constraintsData: initialConstraints,
    });
    const text = "你好，这里也可以直接聊架构问题。";
    const result: AgentTurnResult = {
      status: "succeeded",
      destination: "conversation",
      text,
      constraints: { projectGoal: "不应写入的模型状态" },
      citations: [],
      graph: null,
    };
    const { service, execute } = createService(result);
    execute.mockImplementationOnce(async (_turn, options) => {
      await options?.onTextDelta?.(text);
      await dataSource.getRepository(AgentStateEntity).update(state.id, {
        version: 4,
        constraintsData: concurrentConstraints,
      });
      return result;
    });

    const run = await service.accept(
      owner.uuid,
      conversation.uuid,
      { content: "你好" },
      randomUUID(),
    );
    const events = await executeWithStream(service, owner.uuid, run.id);
    const snapshot = await service.snapshot(owner.uuid, run.id);

    expect(snapshot).toMatchObject({
      run: { status: "succeeded", finishReason: "stop" },
      message: { content: text, graphSnapshot: null },
    });
    expect(events.map(({ frame }) => frame)).toContainEqual({
      type: "text-delta",
      messageId: run.assistantMessageId,
      content: text,
    });
    expect(events.at(-2)?.frame).toMatchObject({
      type: "done",
      assistantMessageId: run.assistantMessageId,
      finishReason: "stop",
    });
    expect(events.at(-1)?.frame).toBe(SSE_DONE);
    expect(
      await dataSource
        .getRepository(AgentStateEntity)
        .findOneByOrFail({ id: state.id }),
    ).toMatchObject({
      version: 4,
      currentStep: "succeeded",
      constraintsData: concurrentConstraints,
    });
  });

  it("commits only the scoped rename once and replays it from PostgreSQL after buffer loss", async () => {
    const { owner, conversation, readDraft } = await seedDraft(initialGraph);
    const message = { content: "只把订单库改名为主订单库" };
    const key = randomUUID();
    const { service, engine, execute, executeTask } = createRenameService();
    const run = await service.accept(
      owner.uuid,
      conversation.uuid,
      message,
      key,
    );
    const events = await executeWithStream(service, owner.uuid, run.id);
    const snapshot = await service.snapshot(owner.uuid, run.id);
    expect(snapshot).toMatchObject({
      run: { status: "succeeded", finishReason: "stop" },
      draftVersion: 5,
      message: {
        graphSnapshot: renamedGraph,
        content: expect.stringContaining("草稿第 5 版"),
      },
    });
    const assistant = await dataSource
      .getRepository(MessageEntity)
      .findOneByOrFail({
        uuid: run.assistantMessageId,
        conversationId: conversation.id,
      });
    expect(assistant.graphSnapshot).toEqual(renamedGraph);
    expect(assistant.content).toBe(snapshot.message.content);
    const graphFrame = {
      type: "graph",
      graph: assistant.graphSnapshot,
      replace: true,
    };
    const frames = events.map(({ frame }) => frame);
    expect(
      frames.filter(
        (frame) => typeof frame !== "string" && frame.type === "graph",
      ),
    ).toEqual([graphFrame]);
    expect(frames.at(-1)).toBe(SSE_DONE);

    const restarted = new AgentRunService({ dataSource }, engine);
    const duplicate = await restarted.accept(
      owner.uuid,
      conversation.uuid,
      message,
      key,
    );
    expect(duplicate).toEqual(snapshot.run);
    const replayed = await restarted.snapshot(owner.uuid, duplicate.id);
    const reconnect = restarted.events.subscribe(
      replayed,
      randomUUID(),
      events.at(-1)?.id,
      () => undefined,
    );
    reconnect.unsubscribe();
    expect(reconnect.backlog.map(({ frame }) => frame)).toEqual([
      expect.objectContaining({ type: "run-start", runId: run.id }),
      {
        type: "text-delta",
        messageId: run.assistantMessageId,
        content: assistant.content,
        replace: true,
      },
      graphFrame,
      {
        type: "done",
        assistantMessageId: run.assistantMessageId,
        finishReason: "stop",
      },
      SSE_DONE,
    ]);
    await restarted.execute(owner.uuid, duplicate.id);
    expect(execute).toHaveBeenCalledTimes(1);
    expect(executeTask).not.toHaveBeenCalled();
    expect(await readDraft()).toEqual({
      draftVersion: 5,
      graph: renamedGraph,
      layout,
    });
    await waitForEditExtras(service, owner.uuid, run.id);
  });

  it("commits only the requested cache node and directed connection", async () => {
    const { owner, conversation, readDraft } = await seedDraft(initialGraph);
    const expectedGraph: Graph = {
      ...initialGraph,
      nodes: [...initialGraph.nodes, cacheNode],
      edges: [...initialGraph.edges, cacheEdge],
    };
    const { service, executeTask } = createGraphEditService(cachePatch);
    const run = await service.accept(
      owner.uuid,
      conversation.uuid,
      { content: ADD_CACHE_REQUEST },
      randomUUID(),
    );

    const events = await executeWithStream(service, owner.uuid, run.id);
    const snapshot = await service.snapshot(owner.uuid, run.id);

    expect(snapshot).toMatchObject({
      run: { status: "succeeded", finishReason: "stop" },
      draftVersion: 5,
      message: {
        graphSnapshot: expectedGraph,
        content: expect.stringContaining("草稿第 5 版"),
      },
    });
    expect(await readDraft()).toEqual({
      draftVersion: 5,
      graph: expectedGraph,
      layout,
    });
    expect(
      events
        .map(({ frame }) => frame)
        .filter((frame) => typeof frame !== "string" && frame.type === "graph"),
    ).toEqual([{ type: "graph", graph: expectedGraph, replace: true }]);
    expect(events.at(-1)?.frame).toBe(SSE_DONE);
    expect(executeTask).toHaveBeenCalledTimes(1);
    await waitForEditExtras(service, owner.uuid, run.id);
  });

  it("resumes a scoped cache edit on the same run and replays the saved graph after buffer expiry", async () => {
    const duplicateSourceGraph: Graph = {
      ...initialGraph,
      nodes: [
        ...initialGraph.nodes,
        { id: "api-secondary", label: "订单服务", type: "service" },
      ],
    };
    const expectedGraph: Graph = {
      ...duplicateSourceGraph,
      nodes: [...duplicateSourceGraph.nodes, cacheNode],
      edges: [...duplicateSourceGraph.edges, cacheEdge],
    };
    const { owner, conversation, readDraft } =
      await seedDraft(duplicateSourceGraph);
    const explanationGraphs: (Graph | null | undefined)[] = [];
    const model = {
      classify: vi.fn<AgentModel["classify"]>().mockResolvedValue({
        intents: ["explain_graph", "edit_graph"],
        rewrittenInput: "解释旧图和修改后的新图，再添加缓存。",
        complexity: "complex",
        question: null,
        constraintUpdates: {},
      }),
      resolveClarification: vi.fn<AgentModel["resolveClarification"]>(),
      plan: vi.fn<AgentModel["plan"]>().mockResolvedValue({
        tasks: (["explain_graph", "edit_graph", "explain_graph"] as const).map(
          (intent) => ({
            intent,
            instruction: intent,
            requiresKnowledge: false,
          }),
        ),
      }),
      executeConversation: vi.fn<AgentModel["executeConversation"]>(),
      executeTask: vi
        .fn<AgentModel["executeTask"]>()
        .mockImplementation(async ({ turn, task }) => {
          if (task.intent === "edit_graph")
            return { text: "已新增 Redis。", patch: cachePatch };
          explanationGraphs.push(turn.draftGraph);
          return { text: task.instruction };
        }),
      generateExtras: vi.fn<AgentModel["generateExtras"]>().mockResolvedValue({
        title: null,
        suggestedQuestions: [BACKUP_QUESTION],
      }),
    } satisfies AgentModel;
    const engine = createAgentEngine({ model });
    const service = new AgentRunService({ dataSource }, engine);
    const originalInput =
      "先解释当前图，再新增名为 Redis 的缓存节点，只加一条从订单服务到 Redis 的连线，最后解释新版。原有节点和连线不变。";
    const run = await service.accept(
      owner.uuid,
      conversation.uuid,
      { content: originalInput },
      randomUUID(),
    );

    await service.execute(owner.uuid, run.id);
    const pending = await service.snapshot(owner.uuid, run.id);
    const firstInterruptId = pending.interrupt?.interruptId;
    expect(pending).toMatchObject({
      run: { id: run.id, status: "waiting_input" },
      draftVersion: 4,
      message: { graphSnapshot: null },
      interrupt: { payload: { question: expect.stringContaining("多个节点") } },
    });
    if (!firstInterruptId)
      throw new Error("expected a duplicate-source clarification");
    const persistedRun = await dataSource
      .getRepository(RunEntity)
      .findOneByOrFail({ uuid: run.id });
    expect(persistedRun.metadata).toMatchObject({
      checkpoint: {
        cacheAddition: {
          request: { label: "Redis", source: "订单服务" },
          answerKind: "source",
        },
      },
    });
    expect(await readDraft()).toEqual({
      draftVersion: 4,
      graph: duplicateSourceGraph,
      layout,
    });
    expect(model.executeTask).not.toHaveBeenCalled();

    const resumed = await service.resume(
      owner.uuid,
      run.id,
      firstInterruptId,
      "节点 ID api",
    );
    expect(resumed).toMatchObject({
      id: run.id,
      userMessageId: run.userMessageId,
      assistantMessageId: run.assistantMessageId,
      status: "queued",
    });
    const events = await executeWithStream(service, owner.uuid, run.id);
    const snapshot = await service.snapshot(owner.uuid, run.id);

    expect(snapshot).toMatchObject({
      run: { id: run.id, status: "succeeded", finishReason: "stop" },
      draftVersion: 5,
      message: {
        graphSnapshot: expectedGraph,
        content: expect.stringContaining("草稿第 5 版"),
      },
    });
    expect(explanationGraphs).toEqual([duplicateSourceGraph, expectedGraph]);
    expect(
      model.executeTask.mock.calls.map(([{ task }]) => task.intent),
    ).toEqual(["explain_graph", "edit_graph", "explain_graph"]);
    expect(await readDraft()).toEqual({
      draftVersion: 5,
      graph: expectedGraph,
      layout,
    });
    expect(
      events
        .map(({ frame }) => frame)
        .filter((frame) => typeof frame !== "string" && frame.type === "graph"),
    ).toEqual([{ type: "graph", graph: expectedGraph, replace: true }]);
    expect(events.at(-1)?.frame).toBe(SSE_DONE);
    const completedRun = await dataSource
      .getRepository(RunEntity)
      .findOneByOrFail({ uuid: run.id });
    expect(completedRun.metadata).not.toHaveProperty("checkpoint");
    expect(completedRun.metadata).toMatchObject({
      usedInterrupts: { [firstInterruptId]: expect.any(String) },
    });
    await waitForEditExtras(service, owner.uuid, run.id);

    const originalTime = Date.now();
    const clock = vi
      .spyOn(Date, "now")
      .mockReturnValue(originalTime + 11 * 60_000);
    try {
      const persistedSnapshot = await service.snapshot(owner.uuid, run.id);
      const replay = service.events.subscribe(
        persistedSnapshot,
        randomUUID(),
        events[0]?.id,
        () => undefined,
      );
      replay.unsubscribe();
      expect(replay.backlog[0]?.frame).toMatchObject({
        type: "run-start",
        runId: run.id,
      });
      expect(replay.backlog.map(({ frame }) => frame)).toContainEqual({
        type: "graph",
        graph: expectedGraph,
        replace: true,
      });
    } finally {
      clock.mockRestore();
    }
  });

  it("rejects a cache patch that also changes an existing node description", async () => {
    const { owner, conversation, readDraft } = await seedDraft(initialGraph);
    const { service, executeTask } = createGraphEditService({
      ...cachePatch,
      upsertNodes: [
        cacheNode,
        { ...orderDatabase, description: "归档已取消订单" },
      ],
    });
    const run = await service.accept(
      owner.uuid,
      conversation.uuid,
      { content: ADD_CACHE_REQUEST },
      randomUUID(),
    );

    const events = await executeWithStream(service, owner.uuid, run.id);
    const snapshot = await service.snapshot(owner.uuid, run.id);

    expect(snapshot).toMatchObject({
      run: {
        status: "failed",
        finishReason: "error",
        error: { code: "GRAPH_INVALID" },
      },
      draftVersion: 4,
      message: { graphSnapshot: null },
    });
    expect(await readDraft()).toEqual({
      draftVersion: 4,
      graph: initialGraph,
      layout,
    });
    const frames = events.map(({ frame }) => frame);
    expect(
      frames.some(
        (frame) => typeof frame !== "string" && frame.type === "graph",
      ),
    ).toBe(false);
    expect(frames.slice(-3)).toEqual([
      expect.objectContaining({ type: "error", code: "GRAPH_INVALID" }),
      {
        type: "done",
        assistantMessageId: run.assistantMessageId,
        finishReason: "error",
      },
      SSE_DONE,
    ]);
    expect(executeTask).toHaveBeenCalledTimes(1);
  });

  it("keeps the existing draft and emits no graph for a scoped rename to the same name", async () => {
    const { owner, conversation, readDraft } = await seedDraft(renamedGraph);
    const message = { content: "只把主订单库改名为主订单库" };
    const { service, executeTask } = createRenameService();
    const run = await service.accept(
      owner.uuid,
      conversation.uuid,
      message,
      randomUUID(),
    );
    const events = await executeWithStream(service, owner.uuid, run.id);
    const snapshot = await service.snapshot(owner.uuid, run.id);
    expect(snapshot).toMatchObject({
      run: { status: "succeeded", finishReason: "stop" },
      draftVersion: 4,
      message: { graphSnapshot: null },
    });
    expect(
      events.some(
        ({ frame }) => typeof frame !== "string" && frame.type === "graph",
      ),
    ).toBe(false);
    expect(events.at(-1)?.frame).toBe(SSE_DONE);
    expect(executeTask).not.toHaveBeenCalled();
    expect(await readDraft()).toEqual({
      draftVersion: 4,
      graph: renamedGraph,
      layout,
    });
    await waitForEditExtras(service, owner.uuid, run.id);
  });

  it("re-asks for an invalid rename answer and keeps the original node reference", async () => {
    const { owner, conversation, readDraft } = await seedDraft(initialGraph);
    await dataSource.getRepository(MessageEntity).save({
      conversationId: conversation.id,
      role: "user",
      content: "我在考虑调整订单库的名字。",
    });
    const { service, executeTask } = createRenameService();
    const run = await service.accept(
      owner.uuid,
      conversation.uuid,
      { content: "只把那个库改名" },
      randomUUID(),
    );
    const waitingForName = {
      run: { id: run.id, status: "waiting_input" },
      draftVersion: 4,
      message: { graphSnapshot: null },
      interrupt: {
        kind: "clarification",
        payload: { question: expect.stringContaining("新名称") },
      },
    };
    await service.execute(owner.uuid, run.id);
    const first = await service.snapshot(owner.uuid, run.id);
    expect(first).toMatchObject(waitingForName);

    const invalid = await service.accept(
      owner.uuid,
      conversation.uuid,
      { content: "「用户库」或者「临时替代名」" },
      randomUUID(),
    );
    expect(invalid).toMatchObject({ id: run.id, status: "queued" });
    await service.execute(owner.uuid, run.id);
    const reasked = await service.snapshot(owner.uuid, run.id);
    expect(reasked).toMatchObject(waitingForName);
    expect(reasked.interrupt?.interruptId).not.toBe(
      first.interrupt?.interruptId,
    );
    expect(await readDraft()).toEqual({
      draftVersion: 4,
      graph: initialGraph,
      layout,
    });

    const corrected = await service.accept(
      owner.uuid,
      conversation.uuid,
      { content: "主订单库" },
      randomUUID(),
    );
    expect(corrected).toMatchObject({ id: run.id, status: "queued" });
    await service.execute(owner.uuid, run.id);
    expect(await service.snapshot(owner.uuid, run.id)).toMatchObject({
      run: { id: run.id, status: "succeeded", finishReason: "stop" },
      message: { id: run.assistantMessageId, graphSnapshot: renamedGraph },
      draftVersion: 5,
      interrupt: null,
    });
    expect(await readDraft()).toEqual({
      draftVersion: 5,
      graph: renamedGraph,
      layout,
    });
    expect(executeTask).not.toHaveBeenCalled();
    await waitForEditExtras(service, owner.uuid, run.id);
  });

  it("cancels a scoped rename after its candidate is ready and before commit", async () => {
    const { owner, conversation, readDraft } = await seedDraft(initialGraph);
    const { service, execute, executeTurn, executeTask } =
      createRenameService();
    let notifyCandidate: (candidate: AgentTurnResult) => void = () => undefined;
    const candidateReady = new Promise<AgentTurnResult>((resolve) => {
      notifyCandidate = resolve;
    });
    let releaseCandidate: () => void = () => undefined;
    const commitGate = new Promise<void>((resolve) => {
      releaseCandidate = resolve;
    });
    execute.mockImplementationOnce(async (turn, options) => {
      const candidate = await executeTurn(turn, options);
      notifyCandidate(candidate);
      await commitGate;
      return candidate;
    });
    const run = await service.accept(
      owner.uuid,
      conversation.uuid,
      { content: "只把订单库改名为主订单库" },
      randomUUID(),
    );
    const running = executeWithStream(service, owner.uuid, run.id);
    let events: Awaited<typeof running>;
    try {
      expect(await Promise.race([candidateReady, running])).toMatchObject({
        status: "succeeded",
        graph: renamedGraph,
      });
      await expect(service.cancel(owner.uuid, run.id)).resolves.toMatchObject({
        status: "canceled",
      });
    } finally {
      releaseCandidate();
      events = await running;
    }
    const snapshot = await service.snapshot(owner.uuid, run.id);
    expect(snapshot).toMatchObject({
      run: { status: "canceled", finishReason: "canceled", error: null },
      message: { graphSnapshot: null },
      draftVersion: 4,
    });
    expect(snapshot.message.content).not.toContain("已保存到画布");
    expect(
      events.some(
        ({ frame }) => typeof frame !== "string" && frame.type === "graph",
      ),
    ).toBe(false);
    expect(events.slice(-2).map(({ frame }) => frame)).toEqual([
      {
        type: "done",
        assistantMessageId: run.assistantMessageId,
        finishReason: "canceled",
      },
      SSE_DONE,
    ]);
    expect(await readDraft()).toEqual({
      draftVersion: 4,
      graph: initialGraph,
      layout,
    });
    expect(executeTask).not.toHaveBeenCalled();
  });

  it("checks ownership and replays the same accepted run for a duplicate key", async () => {
    const { owner, conversation } = await createConversation();
    const { service } = createService({
      status: "succeeded",
      graph,
      constraints: {},
      citations: [],
      text: "生成完成",
    });
    const key = randomUUID();
    const message = { content: "设计架构" };
    await expect(
      service.accept(randomUUID(), conversation.uuid, message, key),
    ).rejects.toMatchObject({ response: { code: "CONVERSATION_NOT_FOUND" } });
    const first = await service.accept(
      owner.uuid,
      conversation.uuid,
      message,
      key,
    );
    const repeated = await service.accept(
      owner.uuid,
      conversation.uuid,
      message,
      key,
    );
    expect(repeated).toMatchObject(first);
    await expect(
      service.accept(
        owner.uuid,
        conversation.uuid,
        { content: "别的请求" },
        key,
      ),
    ).rejects.toMatchObject({ response: { code: "IDEMPOTENCY_KEY_REUSED" } });
    await expect(
      service.accept(owner.uuid, conversation.uuid, message, randomUUID()),
    ).rejects.toMatchObject({ response: { code: "CONVERSATION_BUSY" } });
  });

  it("persists clarification and consumes an interrupt once on the same run", async () => {
    const { owner, conversation } = await createConversation();
    const checkpoint = {
      decision: {
        intents: ["generate_graph" as const],
        complexity: "simple" as const,
        rewrittenInput: "画图",
        question: "项目类型？",
        constraintUpdates: {},
      },
      question: "项目类型？",
      attempts: 1,
    };
    const { service, execute, generateExtras } = createService({
      status: "waiting_input",
      checkpoint,
      constraints: {},
      text: checkpoint.question,
    });
    const first = await service.accept(
      owner.uuid,
      conversation.uuid,
      { content: "画图" },
      randomUUID(),
    );
    await service.execute(owner.uuid, first.id);
    const waiting = await service.snapshot(owner.uuid, first.id);
    expect(waiting.run.status).toBe("waiting_input");
    expect(waiting.message.content).toBe(checkpoint.question);
    expect(waiting.interrupt).not.toBeNull();
    expect(generateExtras).not.toHaveBeenCalled();
    const interruptId = waiting.interrupt?.interruptId ?? "";
    const resumedAt = Date.now();
    const resumed = await service.accept(
      owner.uuid,
      conversation.uuid,
      { content: "库存系统" },
      randomUUID(),
    );
    expect(resumed).toMatchObject({
      id: first.id,
      userMessageId: first.userMessageId,
      assistantMessageId: first.assistantMessageId,
      status: "queued",
    });
    const queuedRun = await dataSource
      .getRepository(RunEntity)
      .findOneByOrFail({ uuid: first.id });
    const queuedMetadata = RunMetadata.parse(queuedRun.metadata);
    const queuedAt = queuedMetadata.queuedAt;
    expect(queuedAt).toBeDefined();
    expect(Date.parse(queuedAt ?? "")).toBeGreaterThanOrEqual(resumedAt);
    expect(queuedMetadata).toMatchObject({
      promptVersion: AGENT_PROMPT_VERSION,
      promptVersions: [AGENT_PROMPT_VERSION],
    });
    execute.mockResolvedValue({
      status: "succeeded",
      graph,
      constraints: { projectGoal: "库存系统" },
      citations: [],
      text: "生成完成",
    });
    await service.execute(owner.uuid, first.id);
    const completedRun = await dataSource
      .getRepository(RunEntity)
      .findOneByOrFail({ uuid: first.id });
    const completedMetadata = RunMetadata.parse(completedRun.metadata);
    expect(completedMetadata.queuedAt).toBeUndefined();
    expect(completedMetadata).toMatchObject({
      promptVersion: AGENT_PROMPT_VERSION,
      promptVersions: [AGENT_PROMPT_VERSION],
    });
    const replayed = await service.resume(
      owner.uuid,
      first.id,
      interruptId,
      "库存系统",
    );
    expect(replayed.status).toBe("succeeded");
    expect(execute).toHaveBeenCalledTimes(2);
    expect(execute).toHaveBeenLastCalledWith(
      expect.objectContaining({ input: "画图" }),
      expect.objectContaining({ resume: { checkpoint, answer: "库存系统" } }),
    );
    const saved = await dataSource
      .getRepository(ConversationEntity)
      .findOneByOrFail({ id: conversation.id });
    expect(saved).toMatchObject({ draftVersion: 1, currentDraftGraph: graph });
    expect(
      (
        await dataSource
          .getRepository(AgentStateEntity)
          .findOneByOrFail({ conversationId: conversation.id })
      ).constraintsData,
    ).toEqual({ projectGoal: "库存系统" });
  });

  it("confirms the saved draft in the final reply and replays it after buffer loss", async () => {
    const { owner, conversation } = await createConversation();
    const proposal = "客户端请求进入应用服务。\n\n画布尚未保存。";
    const committed =
      "客户端请求进入应用服务。\n\n已保存到画布（草稿第 1 版）。";
    const result: AgentTurnResult = {
      status: "succeeded",
      graph,
      constraints: {},
      citations: [],
      text: proposal,
    };
    const { service, execute } = createService(result);
    execute.mockImplementation(async (_turn, options) => {
      await options?.onTextDelta?.(proposal);
      return result;
    });
    const run = await service.accept(
      owner.uuid,
      conversation.uuid,
      { content: "画图" },
      randomUUID(),
    );
    await service.execute(owner.uuid, run.id);
    const snapshot = await service.snapshot(owner.uuid, run.id);
    expect(snapshot.message).toMatchObject({
      content: committed,
      graphSnapshot: graph,
    });
    expect(
      await dataSource
        .getRepository(ConversationEntity)
        .findOneByOrFail({ id: conversation.id }),
    ).toMatchObject({
      draftVersion: 1,
      currentDraftGraph: graph,
    });

    const replayFrames = (events: RunEvents) => {
      const subscription = events.subscribe(
        snapshot,
        randomUUID(),
        undefined,
        () => undefined,
      );
      subscription.unsubscribe();
      return subscription.backlog.map(({ frame }) => frame);
    };
    const liveText = replayFrames(service.events).filter(
      (frame) => typeof frame !== "string" && frame.type === "text-delta",
    );
    expect(liveText).toMatchObject([
      { content: proposal },
      { content: committed, replace: true },
    ]);
    expect(replayFrames(new RunEvents())).toEqual(
      expect.arrayContaining([
        {
          type: "text-delta",
          messageId: run.assistantMessageId,
          content: committed,
          replace: true,
        },
        { type: "graph", graph, replace: true },
      ]),
    );
  });

  it("keeps a newer draft when the current run finishes against a stale version", async () => {
    const { owner, conversation } = await createConversation();
    const { service, execute } = createService({
      status: "succeeded",
      graph,
      constraints: {},
      citations: [],
      text: "生成完成",
    });
    const newer: Graph = {
      nodes: [{ id: "edited", type: "service", label: "较新的画布" }],
      edges: [],
    };
    const proposal = "这轮生成了应用服务节点，已保存到当前画布。";
    execute.mockImplementation(async (_turn, options) => {
      await options?.onTextDelta?.(proposal);
      await dataSource
        .getRepository(ConversationEntity)
        .update(conversation.id, { draftVersion: 1, currentDraftGraph: newer });
      return {
        status: "succeeded",
        graph,
        constraints: {},
        citations: [],
        text: proposal,
      };
    });
    const run = await service.accept(
      owner.uuid,
      conversation.uuid,
      { content: "画图" },
      randomUUID(),
    );
    await service.execute(owner.uuid, run.id);
    expect(await service.snapshot(owner.uuid, run.id)).toMatchObject({
      run: {
        status: "failed",
        error: {
          code: "DRAFT_VERSION_CONFLICT",
          message: expect.stringContaining("本次改动未保存"),
        },
      },
      message: { content: "这轮生成了应用服务节点。", graphSnapshot: null },
    });
    expect(
      await dataSource
        .getRepository(ConversationEntity)
        .findOneByOrFail({ id: conversation.id }),
    ).toMatchObject({ draftVersion: 1, currentDraftGraph: newer });
  });

  it("saves suggestions after completion without overwriting a manually renamed title", async () => {
    const { owner, conversation } = await createConversation();
    const { service, generateExtras } = createService({
      status: "succeeded",
      graph,
      constraints: {},
      citations: [],
      text: "生成完成",
    });
    let resolveExtras: (extras: {
      title: string;
      suggestedQuestions: string[];
    }) => void = () => undefined;
    generateExtras.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveExtras = resolve;
        }),
    );

    const run = await service.accept(
      owner.uuid,
      conversation.uuid,
      { content: "画图" },
      randomUUID(),
    );
    await service.execute(owner.uuid, run.id);
    expect((await service.snapshot(owner.uuid, run.id)).run.status).toBe(
      "succeeded",
    );
    await dataSource
      .getRepository(ConversationEntity)
      .update(conversation.id, { title: "我的图" });
    resolveExtras({ title: "自动标题", suggestedQuestions: ["如何扩容？"] });

    await vi.waitFor(async () => {
      expect(
        (await service.snapshot(owner.uuid, run.id)).message.metadata
          ?.suggestedQuestions,
      ).toEqual(["如何扩容？"]);
    });
    expect(
      (
        await dataSource
          .getRepository(ConversationEntity)
          .findOneByOrFail({ id: conversation.id })
      ).title,
    ).toBe("我的图");
  });

  it("returns only ready chunks from the authorized project and attachment selection", async () => {
    const { project } = await createConversation();
    const other = await createConversation();
    const vector = [1, ...Array<number>(1535).fill(0)];
    const addChunk = async (
      projectId: string,
      fileName: string,
      status: string,
      fileType = "text",
      withChunk = true,
    ) => {
      const file = await dataSource.getRepository(KnowledgeFileEntity).save({
        projectId,
        fileName,
        status,
        fileType,
        mimeType: fileType === "image" ? "image/png" : "text/plain",
        fileUrl: `file/${fileName}`,
      });
      if (withChunk) {
        await dataSource.getRepository(DocumentChunkEntity).save({
          projectId,
          knowledgeId: file.id,
          content: fileName,
          embedding: JSON.stringify(vector),
        });
      }
      return file;
    };
    const visible = await addChunk(project.id, "可检索.md", "ready");
    await addChunk(project.id, "未解析.md", "processing");
    const privateFile = await addChunk(
      other.project.id,
      "其他项目.md",
      "ready",
    );
    const search = createKnowledgeSearch(dataSource, async () => [vector]);
    await expect(
      search({ projectId: project.uuid, attachments: [], query: "项目需求" }),
    ).resolves.toEqual([
      {
        fileId: visible.uuid,
        fileName: "可检索.md",
        snippet: "可检索.md",
        score: 1,
      },
    ]);
    await expect(
      search({
        projectId: project.uuid,
        attachments: [privateFile.uuid],
        query: "项目需求",
      }),
    ).resolves.toEqual([]);
    const indexedImage = await addChunk(
      project.id,
      "架构图.png",
      "ready",
      "image",
    );
    const legacyImage = await addChunk(
      project.id,
      "旧图片.png",
      "ready",
      "image",
      false,
    );
    await expect(
      search({
        projectId: project.uuid,
        attachments: [indexedImage.uuid],
        query: "架构图",
      }),
    ).resolves.toEqual([
      {
        fileId: indexedImage.uuid,
        fileName: "架构图.png",
        snippet: "架构图.png",
        score: 1,
      },
    ]);
    await expect(
      search({
        projectId: project.uuid,
        attachments: [legacyImage.uuid],
        query: "旧图片",
      }),
    ).rejects.toThrow("「旧图片.png」已完成图片读取，暂时没有可引用的文本。");
  });
});
