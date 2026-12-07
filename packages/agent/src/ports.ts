import type {
  AgentCheckpoint,
  AgentConversationInput,
  AgentDecision,
  AgentDestination,
  AgentExtrasInput,
  AgentKnowledgeQuery,
  AgentTask,
  AgentTurn,
  Citation,
  RunStage,
  Usage,
} from "@arch-flow/shared";

/** The engine validates every model response before acting on it. */
export type AgentModel = {
  classify: (turn: AgentTurn, signal?: AbortSignal) => Promise<unknown>;
  resolveClarification: (
    input: { turn: AgentTurn; checkpoint: AgentCheckpoint; answer: string },
    signal?: AbortSignal,
  ) => Promise<unknown>;
  plan: (
    input: {
      turn: AgentTurn;
      decision: AgentDecision;
      clarificationAnswer?: string;
      graphExplanationOrder: {
        beforeFirstWrite: boolean;
        afterLastWrite: boolean;
      };
      repairReason?: "explain_initial" | "explain_candidate" | "create_first";
    },
    signal?: AbortSignal,
  ) => Promise<unknown>;
  executeConversation: (
    input: AgentConversationInput,
    signal?: AbortSignal,
    onTextDelta?: (delta: string) => void | Promise<void>,
  ) => Promise<unknown>;
  validateEvidence?: (
    input: {
      query: string;
      candidates: Array<Pick<Citation, "fileName" | "snippet">>;
    },
    signal?: AbortSignal,
  ) => Promise<unknown>;
  executeTask: (
    input: {
      turn: AgentTurn;
      decision: AgentDecision;
      task: AgentTask;
      evidence: Citation[];
      priorResults: string[];
      repairOutput?: true;
    },
    signal?: AbortSignal,
    onTextDelta?: (delta: string) => void | Promise<void>,
  ) => Promise<unknown>;
  generateExtras: (
    input: AgentExtrasInput,
    signal?: AbortSignal,
  ) => Promise<unknown>;
};

export type AgentEmbedding = (
  texts: readonly string[],
  signal?: AbortSignal,
) => Promise<number[][]>;

export type CreateAgentEngineOptions = {
  model: AgentModel;
  embed?: AgentEmbedding;
  searchKnowledge?: (
    input: AgentKnowledgeQuery,
    signal?: AbortSignal,
  ) => Promise<Citation[]>;
  onRoute?: (event: {
    source: "rule" | "semantic" | "model" | "resume";
    destination: AgentDestination;
    strategy: "direct" | "planned" | "clarify";
    intents: AgentDecision["intents"];
  }) => void;
};

export type AgentExecutionOptions = {
  resume?: { checkpoint: AgentCheckpoint; answer: string };
  signal?: AbortSignal;
  deadlineAt?: number;
  onStage?: (stage: RunStage) => void;
  onTaskExecuted?: (step: Pick<AgentTask, "intent">) => void;
  onToolCall?: (event: { tool: "searchKnowledge"; success: boolean }) => void;
  onTextDelta?: (delta: string, replace?: true) => void | Promise<void>;
  onUsage?: (usage: Usage) => void;
};

export class AgentExecutionError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = "AgentExecutionError";
  }
}
