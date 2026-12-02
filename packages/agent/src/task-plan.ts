import {
  AgentPlan,
  ERROR_CODES,
  type AgentDecision,
  type AgentIntent,
  type AgentTask,
  type AgentTurn,
} from "@arch-flow/shared";
import { readCanvas } from "./canvas-read.js";
import {
  AgentExecutionError,
  type AgentExecutionOptions,
  type AgentModel,
} from "./ports.js";

const MIN_PLAN_RETRY_BUDGET_MS = 15_000;
const EXPLANATION = "(?:解释|说明|讲解|讲讲|说说)";
const GRAPH_WRITE = "(?:修改|改图|改名|调整|更新|添加|加上|新增|增加|删除|移除|替换|生成)";
const THEN = "(?:然后|再|接着|随后|最后)";
const CLAUSE_TEXT = "[^，,。；;？！?!\\n]";
const SENTENCE_TEXT = "[^。？！?!\\n]";
const OMITTED_EXPLANATION = new RegExp(
  `(?:不要|不用|不必|无需|不需要|不再|先不|别)(?:先|再)?\\s*${EXPLANATION}${CLAUSE_TEXT}*`,
  "gu",
);
const EXPLAIN_CANDIDATE = new RegExp([
  `${GRAPH_WRITE}${SENTENCE_TEXT}{0,80}${THEN}\\s*${EXPLANATION}`,
  `${EXPLANATION}${CLAUSE_TEXT}{0,18}(?:改[完好后]|修改后|更新后|生成后)`,
  `(?:并|${THEN}|[，,])\\s*${EXPLANATION}${CLAUSE_TEXT}{0,12}新(?:版|方案|架构|流程|画布|图)`,
  "\\b(?:then explain|explain (?:the )?(?:updated|modified|new))\\b",
].join("|"), "iu");
const EXPLAIN_INITIAL = new RegExp([
  `(?:先|首先)\\s*${EXPLANATION}(?:一下|下)?\\s*(?:(?:当前|现有|原有|修改前|这张|旧版)${CLAUSE_TEXT}{0,12}(?:架构|画布|图|方案|流程)|原图|旧图)`,
  `(?:先|首先)\\s*${EXPLANATION}${SENTENCE_TEXT}{0,80}${THEN}\\s*${CLAUSE_TEXT}{0,24}${GRAPH_WRITE}`,
  "\\bfirst\\s+(?:explain|describe)\\s+(?:the\\s+)?(?:current|existing|original)\\b",
].join("|"), "iu");
const ORDER_CHANGE = /^\s*(?:不\s*[，,]\s*)?(?:请\s*)?(?:顺序\s*)?(?:改[成为]|换成|还是)\s*(?:先|首先)/u;

export const usesCanvas = (intent: AgentIntent) =>
  intent === "edit_graph" || intent === "explain_graph";

export const writesCanvas = (intent: AgentIntent) =>
  intent === "edit_graph" || intent === "generate_graph";

const readExplanationOrder = (input: string) => {
  const requests = input.replace(OMITTED_EXPLANATION, "");
  return {
    beforeFirstWrite: EXPLAIN_INITIAL.test(requests),
    afterLastWrite: EXPLAIN_CANDIDATE.test(requests),
    omittedExplanation: requests !== input,
  };
};

const graphExplanationOrder = (
  turn: AgentTurn,
  decision: AgentDecision,
  clarificationAnswer: string,
) => {
  if (!decision.intents.includes("explain_graph") || !decision.intents.some(writesCanvas))
    return { beforeFirstWrite: false, afterLastWrite: false };
  const original = readExplanationOrder(turn.input);
  const answer = readExplanationOrder(clarificationAnswer);
  const changedOrder = ORDER_CHANGE.test(clarificationAnswer) &&
    (answer.beforeFirstWrite || answer.afterLastWrite);
  const beforeFirstWrite = answer.beforeFirstWrite || (!changedOrder && original.beforeFirstWrite);
  const afterLastWrite = answer.afterLastWrite || (!changedOrder && original.afterLastWrite) ||
    (!beforeFirstWrite && !original.omittedExplanation && !answer.omittedExplanation &&
      readExplanationOrder(decision.rewrittenInput).afterLastWrite);
  return { beforeFirstWrite, afterLastWrite };
};

const invalidPlan = () => new AgentExecutionError(
  ERROR_CODES.AGENT_INVALID_PLAN,
  "暂时无法安排这个任务，请补充目标或尝试拆分请求。",
);

type PlanRequest = Parameters<AgentModel["plan"]>[0];

const checkPlan = (output: unknown, { turn, decision, graphExplanationOrder }: PlanRequest) => {
  const plan = AgentPlan.safeParse(output);
  if (!plan.success) throw invalidPlan();

  const requested = new Set(decision.intents);
  const covered = new Set<AgentIntent>();
  const startsWithGraph = Boolean(readCanvas(turn)?.nodes.length);
  const { beforeFirstWrite, afterLastWrite } = graphExplanationOrder;
  if (beforeFirstWrite && !startsWithGraph) throw invalidPlan();

  let hasGraph = startsWithGraph;
  let usesGraphBeforeCreation = false;
  let hasGraphWrite = false;
  let explainedInitial = false;
  let explainedAfterWrite = false;
  let explainedAfterLastWrite = false;

  for (const { intent } of plan.data.tasks) {
    if (intent !== "query_knowledge" && !requested.has(intent)) throw invalidPlan();
    if (usesCanvas(intent) && !hasGraph) usesGraphBeforeCreation = true;
    if (intent === "generate_graph") {
      if (covered.has(intent) || (startsWithGraph && covered.has("edit_graph"))) throw invalidPlan();
      hasGraph = true;
    }
    if (writesCanvas(intent)) {
      hasGraphWrite = true;
      explainedAfterLastWrite = false;
    }
    if (intent === "explain_graph") {
      if (hasGraphWrite) {
        explainedAfterWrite = true;
        explainedAfterLastWrite = true;
      } else explainedInitial = true;
    }
    covered.add(intent);
  }
  if (decision.intents.some((intent) => !covered.has(intent))) throw invalidPlan();
  if (usesGraphBeforeCreation) {
    if (!covered.has("generate_graph")) throw invalidPlan();
    return { repairReason: "create_first" as const };
  }
  if (beforeFirstWrite && (!explainedInitial || (!afterLastWrite && explainedAfterWrite)))
    return { repairReason: "explain_initial" as const };
  if (afterLastWrite && (!explainedAfterLastWrite || (explainedInitial && !beforeFirstWrite)))
    return { repairReason: "explain_candidate" as const };
  return { tasks: plan.data.tasks };
};

export const planTasks = async (
  model: AgentModel,
  turn: AgentTurn,
  decision: AgentDecision,
  {
    clarificationAnswer,
    signal,
    deadlineAt,
    explicitExplanationOrder,
  }: Pick<AgentExecutionOptions, "signal" | "deadlineAt"> & Pick<PlanRequest, "clarificationAnswer"> & {
    explicitExplanationOrder?: PlanRequest["graphExplanationOrder"];
  },
): Promise<AgentTask[]> => {
  const request: PlanRequest = {
    turn,
    decision,
    clarificationAnswer,
    graphExplanationOrder: explicitExplanationOrder ?? graphExplanationOrder(turn, decision, clarificationAnswer ?? ""),
  };
  const requestPlan = async (repairReason?: PlanRequest["repairReason"]) => {
    signal?.throwIfAborted();
    const response = await model.plan(repairReason ? { ...request, repairReason } : request, signal);
    signal?.throwIfAborted();
    return checkPlan(response, request);
  };

  const first = await requestPlan();
  if (first.tasks) return first.tasks;
  if (deadlineAt !== undefined && deadlineAt - Date.now() < MIN_PLAN_RETRY_BUDGET_MS)
    throw invalidPlan();
  const corrected = await requestPlan(first.repairReason);
  if (!corrected.tasks) throw invalidPlan();
  return corrected.tasks;
};
