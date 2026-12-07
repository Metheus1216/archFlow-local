import "reflect-metadata";
import { randomUUID } from "node:crypto";
import { appendFile, writeFile } from "node:fs/promises";
import { isDeepStrictEqual } from "node:util";
import { createAgentEngine, createOpenAIAdapter, type AgentModel } from "@arch-flow/agent";
import {
  AgentStateEntity,
  ConversationEntity,
  MessageEntity,
  ProjectEntity,
  RunEntity,
  UserEntity,
  createDataSource,
} from "@arch-flow/db";
import { AgentPlan, AgentTaskResult, GraphInput, SSE_DONE, type AgentIntent, type Graph, type SendMessageInput } from "@arch-flow/shared";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { AgentRunService } from "../../src/modules/run/agent-run.service.js";
import { RunMetadata } from "../../src/modules/run/run-store.js";
import { WorkspaceCanvasService } from "../../src/modules/workspace/workspace-canvas.service.js";
import { CASES, HISTORICAL_GRAPH, RENAME_DRAFT_GRAPH, type ExpectedPhase, type RouteEvent } from "./cases.js";

const LIVE_ENABLED = process.env.ARCHFLOW_AGENT_EVAL === "1";
const REPORT_FILE = process.env.ARCHFLOW_AGENT_EVAL_REPORT;
const CASE_TIMEOUT_MS = 200_000;
const FILE_SETUP_TIMEOUT_MS = 20_000;
const SAVE_VERB = "(?:保存|写入|更新)";
const CANVAS_WORD = "(?:当前)?(?:画布|草稿)";
const SAVE_NEGATION = "(?:尚未|并未|还未|没有|未能|未|无法|不能)(?:直接|实际)?";
const DENIES_SAVE = new RegExp([
  `${SAVE_NEGATION}${SAVE_VERB}(?:到|至)?${CANVAS_WORD}`,
  `${SAVE_NEGATION}(?:在|到|向)${CANVAS_WORD}(?:上|中)?${SAVE_VERB}`,
  `${CANVAS_WORD}${SAVE_NEGATION}${SAVE_VERB}`,
].join("|"), "u");
const CLAIMS_SAVE = /(?:已|成功)(?:经|将[^，。；\n]{1,16})?(?:保存|更新|写入)(?:到|至)?(?:当前)?(?:画布|草稿)|(?:画布|草稿)(?:已|已经)(?:保存|更新)/u;

it.each([
  ["候选方案，尚未写入画布。", true],
  ["此为建议变更，画布尚未保存。", true],
  ["当前草稿并未更新。", true],
  ["本次未修改其余节点，画布已保存。", false],
  ["未表示画布已保存。", false],
] as const)("checks save wording in %s", (text, expected) => {
  expect(DENIES_SAVE.test(text)).toBe(expected);
});

const renameNode = (graph: Graph, id: string, label: string): Graph => ({
  ...graph,
  nodes: graph.nodes.map((node) => (node.id === id ? { ...node, label } : node)),
});

const sortedGraph = (graph: Graph | null) => graph && ({
  ...graph,
  nodes: [...graph.nodes].sort((first, second) => first.id.localeCompare(second.id)),
  edges: [...graph.edges].sort((first, second) => first.id.localeCompare(second.id)),
});

const sameGraph = (first: Graph | null, second: Graph | null) =>
  isDeepStrictEqual(sortedGraph(first), sortedGraph(second));

const hasEdge = (graph: Graph, source: string | undefined, target: string | undefined) =>
  graph.edges.some((edge) => edge.source === source && edge.target === target);

const matchesWrite = (graph: Graph, before: Graph | null, write: NonNullable<ExpectedPhase["write"]>) => {
  if (write.kind === "rename") return before && sameGraph(graph, renameNode(before, write.id, write.label));

  const cache = graph.nodes.find((node) => node.label === "Redis" && node.type === "cache");
  if (write.kind === "cache") {
    if (!before || !cache || before.nodes.some((node) => node.id === cache.id)) return false;
    const preserved = {
      ...graph,
      nodes: graph.nodes.filter((node) => node.id !== cache.id),
      edges: graph.edges.filter((edge) => edge.target !== cache.id && edge.source !== cache.id),
    };
    return sameGraph(preserved, before) &&
      graph.edges.length === before.edges.length + 1 && hasEdge(graph, write.fromId, cache.id);
  }

  const nodeIdsByLabel = new Map(graph.nodes.map(({ label, id }) => [label, id]));
  const requestedPath = write.path.map((label) => nodeIdsByLabel.get(label));
  const cacheCount = write.cacheFrom ? 1 : 0;
  return graph.nodes.length === write.path.length + cacheCount &&
    graph.edges.length === write.path.length - 1 + cacheCount &&
    requestedPath.every((nodeId, index) => nodeId !== undefined &&
      (index === 0 || hasEdge(graph, requestedPath[index - 1], nodeId))) &&
    (!write.cacheFrom || (cache !== undefined && hasEdge(graph, nodeIdsByLabel.get(write.cacheFrom), cache.id)));
};

it("rejects a graph version change when grading a rename", () => {
  const write = { kind: "rename", id: "orders-db", label: "主订单库" } as const;
  const renamed = renameNode(RENAME_DRAFT_GRAPH, write.id, write.label);
  expect(matchesWrite(renamed, RENAME_DRAFT_GRAPH, write)).toBe(true);
  expect(matchesWrite({ ...renamed, version: 2 }, RENAME_DRAFT_GRAPH, write)).toBe(false);
});

describe.runIf(LIVE_ENABLED)("Agent fixed cases with live Chat and PostgreSQL", () => {
  let dataSource: ReturnType<typeof createDataSource>;
  let model: AgentModel;
  let modelName: string;
  let owner: UserEntity;
  let project: ProjectEntity;

  beforeAll(async () => {
    const databaseUrl = process.env.ARCHFLOW_TEST_DATABASE_URL;
    const apiKey = process.env.OPENAI_API_KEY;
    modelName = process.env.OPENAI_MODEL?.trim() ?? "";
    if (!databaseUrl || !apiKey?.trim() || !modelName) {
      throw new Error("真实 Agent 评测需要 ARCHFLOW_TEST_DATABASE_URL、OPENAI_API_KEY 和 OPENAI_MODEL。");
    }
    if (REPORT_FILE) await writeFile(REPORT_FILE, "", { encoding: "utf8", flag: "wx" });
    ({ model } = createOpenAIAdapter({
      chat: { apiKey, model: modelName, baseURL: process.env.OPENAI_BASE_URL },
    }));
    dataSource = await createDataSource(databaseUrl).initialize();
    await dataSource.runMigrations();
    owner = await dataSource.getRepository(UserEntity).save({
      username: "agent-eval",
      email: `${randomUUID()}@agent-eval.test`,
      passwordHash: "fixture",
    });
    project = await dataSource.getRepository(ProjectEntity).save({ userId: owner.id, projectName: "Agent 固定样例" });
  }, FILE_SETUP_TIMEOUT_MS);

  afterAll(async () => {
    if (!dataSource?.isInitialized) return;
    try {
      if (owner) await dataSource.getRepository(UserEntity).delete(owner.id);
    } finally {
      await dataSource.destroy();
    }
  });

  it.each(CASES)("$id", async (sample) => {
    const startGraph = sample.draft ?? null;
    const startVersion = startGraph ? 4 : 0;
    const conversation = await dataSource.getRepository(ConversationEntity).save({
      projectId: project.id,
      title: sample.id,
      currentDraftGraph: startGraph,
      draftVersion: startVersion,
    });
    const messages = dataSource.getRepository(MessageEntity);
    const historical = sample.useHistoricalGraph || sample.answer?.selectHistory
      ? await messages.save({ conversationId: conversation.id, role: "assistant", content: "这是第一版订单图。", graphSnapshot: HISTORICAL_GRAPH })
      : undefined;
    for (const message of sample.history ?? []) await messages.save({ conversationId: conversation.id, ...message });
    if (sample.constraints) {
      await dataSource.getRepository(AgentStateEntity).save({
        conversationId: conversation.id, currentStep: "succeeded", version: 1, constraintsData: sample.constraints,
      });
    }

    const manualGraph = sample.competingSave && startGraph ? renameNode(startGraph, "inventory-db", "实时库存库") : null;
    const canvas = new WorkspaceCanvasService({ dataSource });
    const routes: RouteEvent[] = [];
    const plans: {
      repairReason?: Parameters<AgentModel["plan"]>[0]["repairReason"];
      steps: AgentIntent[] | null;
    }[] = [];
    const executedSteps: AgentIntent[] = [];
    const modelExplanations: { graph: Graph | null; text: string }[] = [];
    const attempts: AgentIntent[] = [];
    let conversationCalls = 0;
    const invalidResults: { intent: AgentIntent; issues: string[] }[] = [];
    const engine = createAgentEngine({
      onRoute: (event) => routes.push(event),
      model: {
        ...model,
        executeConversation: async (...args) => {
          conversationCalls += 1;
          return model.executeConversation(...args);
        },
        plan: async (...args) => {
          const [{ repairReason }] = args;
          const attempt: (typeof plans)[number] = { repairReason, steps: null };
          plans.push(attempt);
          const output = await model.plan(...args);
          const parsed = AgentPlan.safeParse(output);
          attempt.steps = parsed.data?.tasks.map(({ intent }) => intent) ?? null;
          return output;
        },
        executeTask: async (...args) => {
          const [{ turn, task }] = args;
          attempts.push(task.intent);
          const output = await model.executeTask(...args);
          const parsed = AgentTaskResult.safeParse(output);
          if (!parsed.success) {
            invalidResults.push({
              intent: task.intent,
              issues: parsed.error.issues.map(({ path, code }) => `${path.map(String).join(".") || "result"}: ${code}`),
            });
          } else if (task.intent === "explain_graph") {
            modelExplanations.push({ graph: turn.referencedGraph?.graph ?? turn.draftGraph, text: parsed.data.text });
          }
          return output;
        },
      },
    });
    const service = new AgentRunService({ dataSource }, {
      execute: async (turn, options) => {
        const result = await engine.execute(turn, {
          ...options,
          onTaskExecuted: ({ intent }) => { executedSteps.push(intent); },
        });
        if (manualGraph && result.status === "succeeded" && result.graph) {
          await canvas.saveDraft(owner.id, conversation.uuid, { baseVersion: turn.draftVersion, graph: manualGraph });
        }
        return result;
      },
      generateExtras: async () => ({ title: null, suggestedQuestions: [] }),
    });

    const assess = async (runId: string, expected: ExpectedPhase, phase: "first" | "resume") => {
      routes.length = 0;
      plans.length = 0;
      executedSteps.length = 0;
      modelExplanations.length = 0;
      attempts.length = 0;
      conversationCalls = 0;
      invalidResults.length = 0;
      const startedAt = performance.now();
      await service.execute(owner.uuid, runId);
      const elapsedMs = Math.round(performance.now() - startedAt);
      const snapshot = await service.snapshot(owner.uuid, runId);
      const saved = await dataSource.getRepository(ConversationEntity).findOneByOrFail({ id: conversation.id });
      const parsedGraph = GraphInput.nullable().safeParse(saved.currentDraftGraph);
      const afterGraph = parsedGraph.data ?? null;
      const subscribed = service.events.subscribe(snapshot, randomUUID(), undefined, () => {});
      subscribed.unsubscribe();
      const frames = subscribed.backlog.map(({ frame }) => frame);
      const graphFrames = frames.flatMap((frame) => frame !== SSE_DONE && frame.type === "graph" ? [frame.graph] : []);
      const finalText = frames.findLast((frame) => frame !== SSE_DONE && frame.type === "text-delta" && frame.replace);
      const text = snapshot.message.content;
      const status = expected.status ?? "succeeded";
      const expectedSteps = expected.steps ?? (
        status === "succeeded" && expected.destination !== "conversation"
          ? expected.intents ?? []
          : []
      );
      const problems: string[] = [];
      const check = (condition: unknown, problem: string) => { if (!condition) problems.push(problem); };

      check(snapshot.run.status === status, `任务状态应为 ${status}`);
      check(snapshot.run.error?.code === expected.errorCode, `错误码应为 ${expected.errorCode ?? "空"}`);
      check(parsedGraph.success, "保存的草稿不符合共享图定义");
      check(saved.draftVersion === startVersion + Number(Boolean(expected.write || manualGraph)), "草稿版本增量不符合预期");
      check(finalText !== undefined && finalText !== SSE_DONE && finalText.type === "text-delta" && finalText.content === text, "流式结尾与保存正文不一致");
      check((frames.at(-1) === SSE_DONE) === (status !== "waiting_input"), "流式终止状态不一致");
      check(Boolean(snapshot.interrupt) === (status === "waiting_input"), "缺少追问卡片或任务结束后仍有中断");
      check(isDeepStrictEqual(executedSteps, expectedSteps), `任务执行顺序应为 ${expectedSteps.join(" → ") || "空"}`);
      if (expected.modelAttempts) {
        check(isDeepStrictEqual(attempts, expected.modelAttempts), `模型执行步骤应为 ${expected.modelAttempts.join(" → ") || "空"}`);
      }

      const route = routes.at(-1);
      if (expected.source) check(route?.source === expected.source, `意图判断来源应为 ${expected.source}`);
      if (expected.destination)
        check(route?.destination === expected.destination, `执行归属应为 ${expected.destination}`);
      if (expected.conversationCalls !== undefined)
        check(conversationCalls === expected.conversationCalls, `通用对话模型调用应为 ${expected.conversationCalls} 次`);
      if (expected.destination === "conversation") {
        check(plans.length === 0 && attempts.length === 0, "通用对话进入了项目规划或执行");
        const state = await dataSource.getRepository(AgentStateEntity).findOneBy({ conversationId: conversation.id });
        check(sample.constraints
          ? state?.version === 1 && isDeepStrictEqual(state.constraintsData, sample.constraints)
          : state === null, "通用对话写入了项目约束");
      }
      if (expected.intents) {
        check(isDeepStrictEqual(route?.intents.toSorted(), expected.intents.toSorted()), "识别的意图不符合预期");
        const strategy = status === "waiting_input" ? "clarify" : expected.intents.length > 1 ? "planned" : "direct";
        check(route?.strategy === strategy, `执行方式应为 ${strategy}`);
      }

      if (expected.write) {
        check(afterGraph && matchesWrite(afterGraph, startGraph, expected.write), "保存的图未满足指定连线或局部修改范围");
        check(snapshot.message.graphSnapshot !== null && isDeepStrictEqual(snapshot.message.graphSnapshot, afterGraph), "助手图快照与草稿不一致");
        check(graphFrames.length === 1 && isDeepStrictEqual(graphFrames[0], afterGraph), "应只推送一次与草稿一致的图");
        check(!DENIES_SAVE.test(text), "回复否认已经发生的画布保存");
        check(text.endsWith(`已保存到画布（草稿第 ${saved.draftVersion} 版）。`), "回复缺少已提交的草稿版本确认");
        if (expected.write.kind === "rename") check(text.includes(expected.write.label), "回复未提到实际改名结果");
      } else {
        check(sameGraph(afterGraph, manualGraph ?? startGraph), "只读、追问或失败时更改了草稿");
        check(snapshot.message.graphSnapshot === null && graphFrames.length === 0, "本轮不应输出图快照");
        check(!CLAIMS_SAVE.test(text), "回复声称保存了画布，但本轮没有写入");
      }

      if (expectedSteps.includes("explain_graph")) {
        const firstWriteAt = expectedSteps.findIndex((intent) => intent === "edit_graph" || intent === "generate_graph");
        const selected = sample.useHistoricalGraph || (phase === "resume" && sample.answer?.selectHistory);
        const targets = expectedSteps.flatMap((intent, index) => intent === "explain_graph"
          ? [selected ? HISTORICAL_GRAPH : firstWriteAt !== -1 && index > firstWriteAt ? afterGraph : startGraph]
          : []);
        check(modelExplanations.length === targets.length && modelExplanations.every(({ graph }, index) =>
          sameGraph(graph, targets[index] ?? null)), "至少一个解释步骤读取的图版本不对");
      }
      const firstExplanation = modelExplanations[0];
      for (const mention of expected.mentions ?? []) {
        check((firstExplanation?.text ?? text).includes(mention), `回复缺少事实「${mention}」`);
      }
      for (const [index, { mentions, excludes }] of (expected.explanationChecks ?? []).entries()) {
        const explanationText = modelExplanations[index]?.text ?? "";
        for (const mention of mentions) check(explanationText.includes(mention), `第 ${index + 1} 段解释缺少「${mention}」`);
        for (const excluded of excludes ?? []) check(!explanationText.includes(excluded), `第 ${index + 1} 段解释混入了「${excluded}」`);
      }
      for (const excluded of expected.excludes ?? []) check(!text.includes(excluded), `回复混入了「${excluded}」`);

      if (status === "waiting_input" && sample.constraints) {
        const state = await dataSource.getRepository(AgentStateEntity).findOneBy({ conversationId: conversation.id });
        check(isDeepStrictEqual(state?.constraintsData, sample.constraints), "追问前修改了已确认约束");
      }

      const evaluatedRun = await dataSource
        .getRepository(RunEntity)
        .findOneByOrFail({ uuid: runId });
      const runMetadata = RunMetadata.parse(evaluatedRun.metadata);
      const evidence = JSON.stringify({
        id: sample.id, phase, model: modelName, runId, traceId: snapshot.traceId,
        promptVersion: runMetadata.promptVersion,
        promptVersions: runMetadata.promptVersions,
        status: snapshot.run.status, errorCode: snapshot.run.error?.code, errorMessage: snapshot.run.error?.message,
        route, plans, steps: executedSteps, attempts, conversationCalls, invalidResults, elapsedMs,
        versions: [startVersion, saved.draftVersion], nodes: afterGraph?.nodes.map(({ label }) => label) ?? [],
        text, problems,
      });
      if (REPORT_FILE) await appendFile(REPORT_FILE, `${evidence}\n`, "utf8");
      else console.info("[agent-eval]", evidence);

      if (snapshot.run.status === "succeeded") {
        await vi.waitFor(async () => {
          const current = await messages.findOneByOrFail({ uuid: snapshot.message.id });
          expect(current.metadata?.suggestedQuestions).toEqual([]);
        });
      }
      expect.soft(problems, `${sample.id} ${phase} (${runId})`).toEqual([]);
      return { snapshot, version: saved.draftVersion, graph: afterGraph };
    };

    const key = randomUUID();
    const input: SendMessageInput = {
      content: sample.input,
      ...(sample.useHistoricalGraph && historical ? { graphReferenceMessageId: historical.uuid } : {}),
    };
    const first = await service.accept(owner.uuid, conversation.uuid, input, key);
    const firstResult = await assess(first.id, sample.expected, "first");
    if (sample.answer && firstResult.snapshot.run.status === "waiting_input") {
      const resumed = await service.accept(owner.uuid, conversation.uuid, {
        content: sample.answer.input,
        ...(sample.answer.selectHistory && historical ? { graphReferenceMessageId: historical.uuid } : {}),
      }, randomUUID());
      expect(resumed.id).toBe(first.id);
      expect(resumed.assistantMessageId).toBe(first.assistantMessageId);
      await assess(resumed.id, sample.answer.expected, "resume");
    }
    if (sample.replay) {
      const repeated = await service.accept(owner.uuid, conversation.uuid, input, key);
      expect(repeated.id).toBe(first.id);
      const callCount = attempts.length;
      const stepCount = executedSteps.length;
      await service.execute(owner.uuid, repeated.id);
      expect(attempts).toHaveLength(callCount);
      expect(executedSteps).toHaveLength(stepCount);
      expect(await dataSource.getRepository(RunEntity).countBy({ conversationId: conversation.id })).toBe(1);
      expect(await service.snapshot(owner.uuid, repeated.id)).toMatchObject({
        run: firstResult.snapshot.run,
        message: {
          content: firstResult.snapshot.message.content,
          graphSnapshot: firstResult.snapshot.message.graphSnapshot,
        },
      });
      expect(await dataSource.getRepository(ConversationEntity).findOneByOrFail({ id: conversation.id })).toMatchObject({
        draftVersion: firstResult.version, currentDraftGraph: firstResult.graph,
      });
    }
  }, CASE_TIMEOUT_MS);
});
