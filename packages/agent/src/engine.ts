import { isDeepStrictEqual } from "node:util";
import {
  AGENT_CLARIFICATION_LIMIT,
  AgentExtras,
  AgentExtrasInput,
  AgentKnowledgeQuery,
  AgentResume,
  AgentTurn,
  Citation,
  ERROR_CODES,
  type AgentCheckpoint,
  type AgentConstraintKey,
  type AgentDecision,
  type AgentRenameRequest,
  type AgentTask,
  type AgentTurnResult,
  type Graph,
} from "@arch-flow/shared";
import { z } from "zod";
import { locateCanvasRename, readCanvas } from "./canvas-read.js";
import { answerConversation } from "./conversation-agent.js";
import {
  GRAPH_REFERENCE_QUESTION,
  GRAPH_REFERENCE_READ_ONLY_MESSAGE,
  isCurrentGraphRequest,
  isHistoricalGraphRequest,
  isSelectedGraphRequest,
} from "./graph-reference.js";
import { parseKnowledgeRequest } from "./knowledge-request.js";
import { executeProjectTask } from "./project-tasks.js";
import {
  AgentExecutionError,
  type AgentExecutionOptions,
  type CreateAgentEngineOptions,
} from "./ports.js";
import {
  cancelsRename,
  needsRenameConfirmation,
  parseRenameLabel,
  parseRenameRequest,
  parseRenameTarget,
} from "./rename-request.js";
import { createIntentRouter, parseAgentDecision } from "./router.js";
import { mergeConstraints } from "./state.js";
import { planTasks, usesCanvas, writesCanvas } from "./task-plan.js";

const NO_EVIDENCE =
  "当前项目没有检索到可引用的资料。你可以上传并解析相关文档后再试。";
const EXPLANATION_PENDING = "依赖新版的解释未完成。";
const MIN_EXPLANATION_RETRY_BUDGET_MS = 1_000;
const EVIDENCE_BASIS_PREFIX =
  /(?:^|[，,。；;？！?!\n])\s*(?:(?:请|帮我|先|再|然后)\s*){0,3}((?:按照?|根据|基于|依据|遵循|参照)\s*)/gu;
const SOURCE_AND_GRAPH_WRITE =
  /^(?:《[^》\n]{1,32}》|[^，,。；;？！?!\n]{0,26}?(?:规范|标准|文档|资料|知识库|附件)[」”"]?)\s*[，,]?\s*(?:先\s*)?(?:(?:给|为|对)[^，,。；;？！?!\n]{1,24}?)?(?:修改|改图|调整|更新|添加|增加|接入|删除|替换|加|生成|创建|绘制|重画|画)[^，,。；;？！?!\n]*/u;
const CONSTRAINT_LABELS: Record<AgentConstraintKey, string> = {
  projectGoal: "项目目标",
  usersAndScale: "用户与规模",
  teamAndBudget: "团队与预算",
  technology: "技术选型",
  deployment: "部署方式",
  requirements: "项目需求",
};

const getExplicitGraphEvidenceQuery = (input: string): string | undefined => {
  for (const prefix of input.matchAll(EVIDENCE_BASIS_PREFIX)) {
    const sourceAndWrite = SOURCE_AND_GRAPH_WRITE.exec(
      input.slice(prefix.index + prefix[0].length),
    );
    if (sourceAndWrite) return `${prefix[1]}${sourceAndWrite[0]}`.trim();
  }
  return undefined;
};

const isTaskTimeout = (error: unknown): boolean =>
  (error instanceof AgentExecutionError &&
    error.code === ERROR_CODES.AGENT_TASK_TIMEOUT) ||
  (error instanceof DOMException && error.name === "TimeoutError");

const clarify = (
  turn: AgentTurn,
  decision: AgentDecision,
  conflictKey?: AgentConstraintKey,
) => {
  if (conflictKey) {
    const current = turn.constraints[conflictKey];
    const next = decision.constraintUpdates[conflictKey];
    return `已记录的${CONSTRAINT_LABELS[conflictKey]}是「${current?.slice(0, 140)}」，这次提到「${next?.slice(0, 140)}」。请确认采用哪一项。`;
  }
  if (decision.question) return decision.question;
  if (decision.intents.length === 0)
    return "你希望我生成、修改、解释架构图，还是回答一个项目问题？";
  if (
    decision.intents.includes("generate_graph") &&
    !turn.constraints.projectGoal
  ) {
    return "这张架构图要描述什么项目？请告诉我它的目标或主要功能。";
  }
  if (
    !readCanvas(turn)?.nodes.length &&
    decision.intents.some(usesCanvas) &&
    !decision.intents.includes("generate_graph")
  ) {
    return "当前画布是空的。你可以打开已有架构图，或告诉我想先生成什么系统的架构图。";
  }
  return null;
};

const resumeRename = (
  { request, answerKind }: NonNullable<AgentCheckpoint["rename"]>,
  answer: string,
): AgentRenameRequest => {
  const explicit = parseRenameRequest(answer);
  if (explicit) return explicit.standalone ? explicit.request : {};
  if (answerKind === "target") {
    const { target, byId } = parseRenameTarget(answer);
    return { ...request, target, byId };
  }
  if (answerKind === "name") return { ...request, newLabel: parseRenameLabel(answer) };
  return {};
};

const graphReferenceInput = (input: string, rename: ReturnType<typeof parseRenameRequest>) => {
  if (!rename?.standalone) return input;
  const { target, byId } = rename.request;
  return byId === undefined ? target ?? "" : "";
};

const invalidRenamePlan = () => new AgentExecutionError(
  ERROR_CODES.AGENT_INVALID_PLAN,
  "无法按本轮指定的步骤改名，草稿未更新。请分开提出解释和改名要求。",
);

const bindRenameTasks = (tasks: AgentTask[], request: ReturnType<typeof parseRenameRequest>) => {
  const writes = tasks.filter(({ intent }) => writesCanvas(intent));
  const expected = request?.allowsGenerationBefore ? ["generate_graph", "edit_graph"] : ["edit_graph"];
  if (!isDeepStrictEqual(writes.map(({ intent }) => intent), expected)) throw invalidRenamePlan();

  const explanations = request?.explanationInstructions;
  if (!explanations) return tasks;
  const firstWriteIndex = tasks.findIndex(({ intent }) => writesCanvas(intent));
  const renameIndex = tasks.findIndex(({ intent }) => intent === "edit_graph");
  const used = new Set<keyof typeof explanations>();
  const bound = tasks.map((task, index) => {
    if (task.intent !== "explain_graph") return task;
    const phase = index < firstWriteIndex ? "before" : index < renameIndex ? "between" : "after";
    const clauses = explanations[phase];
    if (!clauses.length || used.has(phase)) throw invalidRenamePlan();
    used.add(phase);
    return { ...task, instruction: clauses.join("，") };
  });
  if (used.size !== Object.values(explanations).filter((clauses) => clauses.length > 0).length)
    throw invalidRenamePlan();
  return bound;
};

export const createAgentEngine = (options: CreateAgentEngineOptions) => {
  const { model, searchKnowledge, onRoute } = options;
  const route = createIntentRouter(options);

  const execute = async (
    input: AgentTurn,
    {
      resume,
      signal,
      deadlineAt,
      onStage,
      onTaskExecuted,
      onTextDelta,
    }: AgentExecutionOptions = {},
  ): Promise<AgentTurnResult> => {
    const turn = AgentTurn.parse(input);
    const continuation = resume && AgentResume.parse(resume);
    signal?.throwIfAborted();
    onStage?.("thinking");

    const chosenReference = turn.referencedGraph;
    const latestInput = continuation?.answer ?? turn.input;
    const originalRename = parseRenameRequest(turn.input);
    const clarifiedRename = continuation ? parseRenameRequest(latestInput) : null;
    const requestedRename = originalRename ?? (clarifiedRename?.standalone ? clarifiedRename : null);
    const pendingRename = continuation?.checkpoint.rename;
    const hasExplicitRename = requestedRename?.standalone ||
      requestedRename?.allowsGenerationBefore || Boolean(requestedRename?.explanationOrder);
    const cancelingRename = Boolean(continuation && (pendingRename || originalRename) && cancelsRename(latestInput));
    let rename = cancelingRename ? undefined : pendingRename?.request ?? requestedRename?.request;
    if (!cancelingRename && pendingRename?.answerKind)
      rename = resumeRename(pendingRename, latestInput);
    if (
      chosenReference &&
      (rename || isCurrentGraphRequest(turn.input) || isCurrentGraphRequest(latestInput))
    )
      throw new AgentExecutionError(
        ERROR_CODES.AGENT_GRAPH_REFERENCE_READ_ONLY,
        GRAPH_REFERENCE_READ_ONLY_MESSAGE,
      );

    const originalReferenceInput = graphReferenceInput(turn.input, originalRename);
    const answerReferenceInput = pendingRename?.answerKind === "name" && !clarifiedRename
      ? ""
      : graphReferenceInput(latestInput, clarifiedRename);
    const needsReference =
      !chosenReference &&
      ((!cancelingRename && (continuation?.checkpoint.question === GRAPH_REFERENCE_QUESTION ||
        isHistoricalGraphRequest(originalReferenceInput))) ||
        (continuation && isHistoricalGraphRequest(answerReferenceInput)));
    let source: Awaited<ReturnType<typeof route>>["source"] | "resume";
    let decision: AgentDecision;
    let confirmedKey: AgentConstraintKey | undefined;
    if (needsReference) {
      source = continuation ? "resume" : "rule";
      decision = continuation?.checkpoint.decision ?? {
        intents: [],
        rewrittenInput: turn.input,
        complexity: "simple",
        question: GRAPH_REFERENCE_QUESTION,
        constraintUpdates: {},
      };
    } else if (continuation && pendingRename?.answerKind && !cancelingRename) {
      source = "resume";
      decision = { ...continuation.checkpoint.decision, question: null };
    } else if (continuation) {
      source = "resume";
      const { checkpoint } = continuation;
      const resolved = parseAgentDecision(
        await model.resolveClarification({ turn, ...continuation }, signal),
      );
      decision = {
        ...resolved,
        knowledgeDependentIntents:
          resolved.knowledgeDependentIntents ??
          checkpoint.decision.knowledgeDependentIntents,
      };
      const key = checkpoint.conflictKey;
      if (key) {
        const choice = resolved.constraintUpdates[key];
        if (choice !== undefined && resolved.question === null)
          confirmedKey = key;
        // Keep the original proposal pending until the answer resolves this conflict.
        const constraintUpdates = {
          ...checkpoint.decision.constraintUpdates,
          ...resolved.constraintUpdates,
        };
        const pending = checkpoint.decision.constraintUpdates[key];
        if (!confirmedKey && pending !== undefined)
          constraintUpdates[key] = pending;
        decision = { ...decision, constraintUpdates };
      }
    } else if (requestedRename?.standalone) {
      source = "rule";
      decision = {
        intents: ["edit_graph"],
        rewrittenInput: turn.input,
        complexity: "simple",
        question: null,
        constraintUpdates: {},
      };
    } else {
      const routed = await route(turn, signal);
      ({ source, decision } = routed);
      signal?.throwIfAborted();
      if (!hasExplicitRename && decision.destination === "conversation") {
        onRoute?.({ source, destination: "conversation", strategy: "direct", intents: decision.intents });
        const text = await answerConversation(
          model,
          { input: turn.input, history: turn.history },
          { signal, onTextDelta },
          routed.standaloneReply,
        );
        onStage?.("finalizing");
        return {
          status: "succeeded",
          destination: "conversation",
          text,
          constraints: turn.constraints,
          citations: [],
          graph: null,
        };
      }
    }
    signal?.throwIfAborted();
    decision = { ...decision, destination: "project" };

    if (cancelingRename) {
      const reads = decision.intents.filter((intent) => !writesCanvas(intent));
      if (!reads.length && !needsReference) {
        return { status: "succeeded", text: "这轮改名已取消。", constraints: turn.constraints, citations: [], graph: null };
      }
      decision = { ...decision, intents: reads };
    }
    if (!hasExplicitRename && !pendingRename && !decision.intents.includes("edit_graph"))
      rename = undefined;
    if (!cancelingRename && !needsReference && !rename && decision.intents.some(writesCanvas) &&
      [turn.input, latestInput].some(needsRenameConfirmation))
      rename = {};

    const useSelectedGraph = chosenReference && (
      decision.intents.includes("explain_graph") ||
      isSelectedGraphRequest(originalReferenceInput) ||
      continuation?.checkpoint.question === GRAPH_REFERENCE_QUESTION ||
      (continuation && isSelectedGraphRequest(answerReferenceInput))
    );
    if (chosenReference) {
      if (rename || decision.intents.some(writesCanvas))
        throw new AgentExecutionError(
          ERROR_CODES.AGENT_GRAPH_REFERENCE_READ_ONLY,
          GRAPH_REFERENCE_READ_ONLY_MESSAGE,
        );
      if (useSelectedGraph && !decision.intents.includes("explain_graph")) {
        const bindToReference = (intents: AgentDecision["intents"]) =>
          intents.map((intent) => intent === "general_chat" ? "explain_graph" : intent);
        decision = {
          ...decision,
          intents: bindToReference(decision.intents),
          knowledgeDependentIntents: decision.knowledgeDependentIntents &&
            [...new Set(bindToReference(decision.knowledgeDependentIntents))],
        };
      }
      if (decision.question === GRAPH_REFERENCE_QUESTION)
        decision = { ...decision, question: null };
    }

    const generatesBeforeRename = requestedRename?.allowsGenerationBefore === true;
    const renameExplanationOrder = rename && requestedRename?.explanationOrder;
    if (rename && !needsReference) {
      const reads = decision.intents.filter((intent) => !writesCanvas(intent));
      if (renameExplanationOrder && !reads.includes("explain_graph")) reads.push("explain_graph");
      decision = {
        ...decision,
        intents: [...reads, ...(generatesBeforeRename ? ["generate_graph" as const] : []), "edit_graph"],
      };
    }

    const { constraints, conflictKey } = mergeConstraints(
      turn.constraints,
      decision.constraintUpdates,
      confirmedKey,
    );
    const context = {
      ...turn,
      constraints,
      referencedGraph: useSelectedGraph ? chosenReference : undefined,
    };
    const question = needsReference
      ? GRAPH_REFERENCE_QUESTION
      : clarify(context, decision, conflictKey);

    const requestInput = (
      question: string,
      answerKind?: NonNullable<AgentCheckpoint["rename"]>["answerKind"],
    ): AgentTurnResult => {
      onRoute?.({ source, destination: "project", strategy: "clarify", intents: decision.intents });
      const attempts = (continuation?.checkpoint.attempts ?? 0) + 1;
      if (attempts > AGENT_CLARIFICATION_LIMIT) {
        return {
          status: "succeeded",
          text: `还需要更多信息才能继续。${question}`,
          constraints,
          citations: [],
          graph: null,
        };
      }
      return {
        status: "waiting_input",
        checkpoint: {
          decision, question, attempts, conflictKey,
          ...(rename ? { rename: { request: rename, answerKind } } : {}),
        },
        constraints,
        text: question,
      };
    };
    if (question) return requestInput(question);
    if (rename) {
      const initialGraph = generatesBeforeRename ? undefined : readCanvas(context);
      const binding = locateCanvasRename(rename, context.history, initialGraph);
      if (binding.status === "waiting_input") return requestInput(binding.question, binding.answerKind);
    }

    const [singleIntent] = decision.intents;
    const direct =
      singleIntent &&
      decision.intents.length === 1 &&
      decision.complexity === "simple";
    onRoute?.({
      source,
      destination: "project",
      strategy: direct ? "direct" : "planned",
      intents: decision.intents,
    });
    const proposedTasks: AgentTask[] = direct
      ? [
          {
            intent: singleIntent,
            instruction: decision.rewrittenInput,
            requiresKnowledge: singleIntent === "query_knowledge",
          },
        ]
      : await planTasks(model, context, decision, {
          clarificationAnswer: continuation?.answer,
          explicitExplanationOrder: renameExplanationOrder,
          signal,
          deadlineAt,
        });
    const tasks = rename ? bindRenameTasks(proposedTasks, requestedRename) : proposedTasks;

    const originalSource = parseKnowledgeRequest(turn.input);
    const latestSource = continuation ? parseKnowledgeRequest(continuation.answer) : null;
    const requestedSource = latestSource ?? originalSource;
    const explicitGraphEvidenceQuery =
      (continuation && getExplicitGraphEvidenceQuery(continuation.answer)) ??
      getExplicitGraphEvidenceQuery(turn.input) ??
      (rename && latestSource?.directed && parseRenameRequest(latestSource.instruction) ? latestInput : undefined) ??
      (rename && originalSource?.directed && parseRenameRequest(originalSource.instruction) ? turn.input : undefined);
    let graph: Graph | null = null;
    let workingGraph = context.draftGraph;
    let explanationRetried = false;
    const evidenceByQuery = new Map<string, { citations: Citation[]; unavailableReason?: string }>();
    const priorResults: string[] = [];
    const citations = new Map<string, Citation>();
    const appendResult = async (text: string, streamed = "") => {
      signal?.throwIfAborted();
      const separator = priorResults.length && !streamed ? "\n\n" : "";
      priorResults.push(text);
      if (!text.startsWith(streamed)) {
        await onTextDelta?.(priorResults.join("\n\n"), true);
      } else if (text.length > streamed.length) {
        await onTextDelta?.(separator + text.slice(streamed.length));
      }
    };

    for (const [index, task] of tasks.entries()) {
      signal?.throwIfAborted();
      // Downstream tasks must not mistake the old draft for the requested new graph.
      if (task.intent === "generate_graph") workingGraph = null;
      const isLookup = task.intent === "query_knowledge";
      const writesGraph = writesCanvas(task.intent);
      const explanationPending =
        writesGraph &&
        tasks.slice(index + 1).some(({ intent }) => intent === "explain_graph");
      const requiredGraphQuery = writesGraph
        ? explicitGraphEvidenceQuery
        : undefined;
      const requiresKnowledge =
        task.requiresKnowledge ||
        decision.knowledgeDependentIntents?.includes(task.intent) ||
        requiredGraphQuery !== undefined;
      let evidence: Citation[] = [];
      let unavailableReason: string | undefined;
      if (isLookup || requiresKnowledge) {
        const query = requiredGraphQuery ?? task.instruction;
        let found = evidenceByQuery.get(query);
        if (!found) {
          onStage?.("searching_knowledge");
          const fileNames = requestedSource?.names.length ? requestedSource.names : parseKnowledgeRequest(query)?.names;
          const lookup = AgentKnowledgeQuery.safeParse({
            projectId: turn.projectId,
            attachments: turn.attachments,
            query,
            ...(fileNames?.length ? { fileNames } : {}),
          });
          try {
            const sources = lookup.success ? await searchKnowledge?.(lookup.data, signal) : undefined;
            found = lookup.success ? { citations: z.array(Citation).parse(sources ?? []) }
              : { citations: [], unavailableReason: "资料名称无法识别，请使用项目中显示的文件名。" };
          } catch (error) {
            if (!(error instanceof AgentExecutionError) || error.code !== ERROR_CODES.AGENT_KNOWLEDGE_REQUIRED) throw error;
            found = { citations: [], unavailableReason: error.message };
          }
          evidenceByQuery.set(query, found);
        }
        evidence = found.citations;
        unavailableReason = found.unavailableReason;
      }
      if ((isLookup || requiresKnowledge) && evidence.length === 0) {
        if (!isLookup) {
          const blocked = writesGraph
            ? "架构图操作未执行，草稿未更新。"
            : "需要资料的任务未执行。";
          throw new AgentExecutionError(
            ERROR_CODES.AGENT_KNOWLEDGE_REQUIRED,
            `${blocked}${explanationPending ? EXPLANATION_PENDING : ""}${unavailableReason ?? NO_EVIDENCE}`,
          );
        }
        const message = unavailableReason ?? NO_EVIDENCE;
        if (!priorResults.includes(message)) await appendResult(message);
        onTaskExecuted?.({ intent: task.intent });
        continue;
      }

      const taskTurn = { ...context, draftGraph: workingGraph };
      if (usesCanvas(task.intent) && !readCanvas(taskTurn)?.nodes.length)
        throw new AgentExecutionError(
          ERROR_CODES.GRAPH_INVALID,
          "本轮没有可供解释的有效架构图，草稿未更新。请检查节点后重试。",
        );
      if (writesGraph) onStage?.("drafting_graph");
      let published = "";
      let sinkFailed = false;
      const performTask = async () => {
        let received = "";
        const separator = priorResults.length ? "\n\n" : "";
        const emit =
          onTextDelta && !writesGraph
            ? async (delta: string) => {
                signal?.throwIfAborted();
                received += delta;
                if (published.startsWith(received)) return;
                try {
                  if (received.startsWith(published)) {
                    await onTextDelta(
                      (published ? "" : separator) +
                        received.slice(published.length),
                    );
                  } else {
                    await onTextDelta(
                      priorResults.join("\n\n") + separator + received,
                      true,
                    );
                  }
                  published = received;
                } catch (error) {
                  sinkFailed = true;
                  throw error;
                }
              }
            : undefined;
        return executeProjectTask(
          model,
          { turn: taskTurn, decision, task, evidence, priorResults: [...priorResults] },
          { rename, signal, onTextDelta: emit },
        );
      };

      let result: Awaited<ReturnType<typeof performTask>>;
      for (;;) {
        try {
          result = await performTask();
          break;
        } catch (error) {
          signal?.throwIfAborted();
          if (sinkFailed) throw error;
          if (explanationPending) {
            if (rename && task.intent === "edit_graph" && error instanceof AgentExecutionError)
              throw new AgentExecutionError(error.code, `${error.message}${EXPLANATION_PENDING}`, { cause: error });
            const code =
              error instanceof AgentExecutionError
                ? error.code
                : ERROR_CODES.SERVICE_UNAVAILABLE;
            const failure = task.intent === "edit_graph" ? "修改" : "生成";
            throw new AgentExecutionError(
              code,
              `架构图${failure}失败，草稿未更新。${EXPLANATION_PENDING}请检查要求后重试。`,
              { cause: error },
            );
          }
          if (task.intent !== "explain_graph" || !isTaskTimeout(error))
            throw error;
          const hasRetryTime =
            deadlineAt === undefined ||
            deadlineAt - Date.now() >= MIN_EXPLANATION_RETRY_BUDGET_MS;
          if (!graph || explanationRetried || !hasRetryTime)
            throw new AgentExecutionError(
              ERROR_CODES.AGENT_TASK_TIMEOUT,
              "架构图解释超时，草稿未更新。请重试。",
              { cause: error },
            );
          explanationRetried = true;
        }
      }
      const { nextGraph, text } = result;
      if (nextGraph) {
        workingGraph = nextGraph;
        graph = nextGraph;
      }
      for (const citation of evidence)
        citations.set(
          JSON.stringify([citation.fileId, citation.snippet]),
          citation,
        );
      await appendResult(text, published);
      onTaskExecuted?.({ intent: task.intent });
    }

    signal?.throwIfAborted();
    onStage?.("finalizing");
    return {
      status: "succeeded",
      text: priorResults.join("\n\n"),
      constraints,
      citations: [...citations.values()],
      graph: rename && isDeepStrictEqual(graph, context.draftGraph) ? null : graph,
    };
  };

  const generateExtras = async (
    input: AgentExtrasInput,
    signal?: AbortSignal,
  ) => {
    const request = AgentExtrasInput.parse(input);
    const result = AgentExtras.parse(
      await model.generateExtras(request, signal),
    );
    return {
      title: request.includeTitle ? result.title : null,
      suggestedQuestions: [...new Set(result.suggestedQuestions)],
    };
  };

  return { execute, generateExtras };
};
