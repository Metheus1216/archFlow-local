import type { CreateAgentEngineOptions } from "@arch-flow/agent";
import {
  ERROR_CODES,
  GraphInput,
  type AgentIntent,
  type AgentTurn,
  type Graph,
} from "@arch-flow/shared";

export const DRAFT_GRAPH = GraphInput.parse({
  nodes: [
    { id: "gateway", label: "API 网关", type: "gateway" },
    { id: "orders", label: "订单服务", type: "service" },
    { id: "orders-db", label: "订单库", type: "database" },
    { id: "inventory", label: "库存服务", type: "service" },
    { id: "inventory-db", label: "库存库", type: "database" },
  ],
  edges: [
    { id: "gateway-orders", source: "gateway", target: "orders" },
    { id: "orders-database", source: "orders", target: "orders-db" },
    { id: "gateway-inventory", source: "gateway", target: "inventory" },
    { id: "inventory-database", source: "inventory", target: "inventory-db" },
  ],
});

export const RENAME_DRAFT_GRAPH = GraphInput.parse({
  ...DRAFT_GRAPH,
  version: 1,
  nodes: DRAFT_GRAPH.nodes.map((node) =>
    node.id === "orders-db" ? { ...node, description: "保存订单记录" } : node,
  ),
  edges: DRAFT_GRAPH.edges.map((edge) =>
    edge.id === "orders-database" ? { ...edge, label: "写入订单" } : edge,
  ),
});

export const HISTORICAL_GRAPH = GraphInput.parse({
  nodes: [
    { id: "entry", label: "旧版订单入口", type: "gateway" },
    { id: "legacy-orders", label: "旧版订单服务", type: "service" },
    { id: "legacy-db", label: "归档订单库", type: "database" },
  ],
  edges: [
    { id: "entry-orders", source: "entry", target: "legacy-orders" },
    { id: "orders-archive", source: "legacy-orders", target: "legacy-db" },
  ],
});

export type RouteEvent = Parameters<NonNullable<CreateAgentEngineOptions["onRoute"]>>[0];

export type ExpectedPhase = {
  status?: "succeeded" | "waiting_input" | "failed";
  source?: RouteEvent["source"];
  destination?: RouteEvent["destination"];
  conversationCalls?: number;
  intents?: AgentIntent[];
  steps?: AgentIntent[];
  modelAttempts?: AgentIntent[];
  errorCode?: (typeof ERROR_CODES)[keyof typeof ERROR_CODES];
  mentions?: string[];
  excludes?: string[];
  explanationChecks?: { mentions: string[]; excludes?: string[] }[];
  write?:
    | { kind: "create"; path: string[]; cacheFrom?: string }
    | { kind: "rename"; id: string; label: string }
    | { kind: "cache"; fromId: string };
};

export type EvaluationCase = {
  id: string;
  input: AgentTurn["input"];
  draft?: Graph;
  history?: AgentTurn["history"];
  constraints?: AgentTurn["constraints"];
  useHistoricalGraph?: true;
  expected: ExpectedPhase;
  answer?: { input: AgentTurn["input"]; selectHistory?: true; expected: ExpectedPhase };
  replay?: true;
  competingSave?: true;
};

export const CASES: EvaluationCase[] = [
  {
    id: "route-01",
    input: "你好",
    expected: { source: "rule", destination: "conversation", intents: ["general_chat"], conversationCalls: 0 },
  },
  {
    id: "route-02",
    input: "解释当前架构图",
    draft: DRAFT_GRAPH,
    expected: { source: "rule", intents: ["explain_graph"], mentions: ["订单服务", "库存服务"] },
  },
  {
    id: "route-03",
    input: "API 网关和负载均衡各负责什么？简单说一下。",
    expected: { source: "model", destination: "conversation", intents: ["general_chat"], conversationCalls: 1, mentions: ["网关", "负载均衡"] },
  },
  {
    id: "route-04",
    input: "聊聊 Redis 的取舍。只谈概念，不修改当前架构图。",
    draft: DRAFT_GRAPH,
    expected: { destination: "conversation", intents: ["general_chat"], conversationCalls: 1, mentions: ["Redis"] },
  },
  {
    id: "route-05",
    input: "当前图的库存查询会经过什么节点？只分析，别往画布里加缓存。",
    draft: DRAFT_GRAPH,
    expected: { intents: ["explain_graph"], mentions: ["库存服务", "库存库"] },
  },
  {
    id: "route-06",
    input: "订单请求经过哪个服务，最终写入哪个库？请引用这张图上的名称。",
    draft: DRAFT_GRAPH,
    useHistoricalGraph: true,
    expected: { destination: "project", intents: ["explain_graph"], mentions: ["旧版订单服务", "归档订单库"], excludes: ["库存库"] },
  },
  {
    id: "route-07",
    input: "Git 中 merge 和 rebase 有什么区别？",
    draft: DRAFT_GRAPH,
    useHistoricalGraph: true,
    constraints: { projectGoal: "订单管理系统", deployment: "单机部署" },
    expected: {
      destination: "conversation", intents: ["general_chat"], conversationCalls: 1,
      mentions: ["merge", "rebase"], excludes: ["旧版订单服务", "归档订单库"],
    },
  },
  {
    id: "route-08",
    input: "按我们项目已经确认的部署约束，单体和微服务怎么选？请说明推荐理由。",
    draft: DRAFT_GRAPH,
    constraints: { deployment: "单机部署", teamAndBudget: "三人维护，预算有限" },
    expected: { destination: "project", intents: ["general_chat"], mentions: ["单体", "单机"] },
  },
  {
    id: "route-09",
    input: "你好，帮我画个库存系统架构图。用客户端、库存服务、库存库三个节点，按这个顺序连接。",
    expected: {
      destination: "project", intents: ["generate_graph"],
      write: { kind: "create", path: ["客户端", "库存服务", "库存库"] },
    },
  },
  {
    id: "clarify-01",
    input: "生成架构图",
    expected: { status: "waiting_input", source: "rule", intents: ["generate_graph"], mentions: ["项目"] },
    answer: {
      input: "做一个预约管理系统。请画客户端、预约服务、预约库三部分，用这三个名称并按这个顺序连线。",
      expected: {
        source: "resume",
        intents: ["generate_graph"],
        write: { kind: "create", path: ["客户端", "预约服务", "预约库"] },
      },
    },
  },
  {
    id: "clarify-02",
    input: "解释第一版架构图的订单流程",
    draft: DRAFT_GRAPH,
    expected: { status: "waiting_input", source: "rule", intents: [], mentions: ["用这张图提问"] },
    answer: {
      input: "我选好了，请解释这张图的订单流向。",
      selectHistory: true,
      expected: {
        source: "resume",
        intents: ["explain_graph"],
        mentions: ["旧版订单服务", "归档订单库"],
        excludes: ["库存库"],
      },
    },
  },
  {
    id: "clarify-03",
    input: "解释当前架构图",
    expected: { status: "waiting_input", source: "rule", intents: ["explain_graph"], mentions: ["画布是空的"] },
  },
  {
    id: "clarify-04",
    input: "部署方式改为 Kubernetes，按新部署方式画订单系统。",
    constraints: { projectGoal: "在线订单系统", deployment: "单机 Docker Compose" },
    draft: DRAFT_GRAPH,
    expected: { status: "waiting_input", mentions: ["Docker Compose", "Kubernetes"] },
  },
  {
    id: "clarify-05",
    input: "生成架构图",
    constraints: { projectGoal: "客户端通过报名服务写入报名库的活动报名系统，组件名用客户端、报名服务、报名库" },
    expected: { source: "rule", intents: ["generate_graph"], write: { kind: "create", path: ["客户端", "报名服务", "报名库"] } },
  },
  {
    id: "clarify-06",
    input: "把那个库改名为库存主库",
    draft: DRAFT_GRAPH,
    expected: { status: "waiting_input", source: "rule", intents: ["edit_graph"], modelAttempts: [] },
    answer: {
      input: "把库存库改名为库存主库",
      expected: {
        source: "resume",
        intents: ["edit_graph"],
        modelAttempts: [],
        write: { kind: "rename", id: "inventory-db", label: "库存主库" },
      },
    },
  },
  {
    id: "write-01",
    input: "只把当前图中节点 orders-db 的标签从订单库改为主订单库，其他节点和连线保持原样。",
    draft: RENAME_DRAFT_GRAPH,
    expected: {
      source: "rule",
      intents: ["edit_graph"],
      modelAttempts: [],
      write: { kind: "rename", id: "orders-db", label: "主订单库" },
    },
  },
  {
    id: "write-02",
    input: "把订单库改名为主订单库。",
    draft: DRAFT_GRAPH,
    replay: true,
    expected: {
      source: "rule",
      intents: ["edit_graph"],
      modelAttempts: [],
      write: { kind: "rename", id: "orders-db", label: "主订单库" },
    },
  },
  {
    id: "write-03",
    input: "按刚才说的，只把那个库改名为库存主库。",
    history: [
      { role: "user", content: "我在考虑调整库存库的名字。" },
      { role: "assistant", content: "目前需要讨论的是库存库这个节点的命名。" },
    ],
    draft: DRAFT_GRAPH,
    expected: {
      source: "rule",
      intents: ["edit_graph"],
      modelAttempts: [],
      write: { kind: "rename", id: "inventory-db", label: "库存主库" },
    },
  },
  {
    id: "write-04",
    input: "为在线订单系统画一张最小架构图，只使用客户端、订单服务、订单库这三个节点，按这个顺序连线。",
    expected: { intents: ["generate_graph"], write: { kind: "create", path: ["客户端", "订单服务", "订单库"] } },
  },
  {
    id: "write-05",
    input: "为校园活动报名画一张架构图，客户端向报名服务提交报名，报名服务写入活动数据库。节点名称按这句话来。",
    expected: { intents: ["generate_graph"], write: { kind: "create", path: ["客户端", "报名服务", "活动数据库"] } },
  },
  {
    id: "compound-01",
    input: "新增名为 Redis 的缓存节点，只增加库存服务到 Redis 的连线，原来的节点和连线不动，然后解释加缓存后的库存查询。",
    draft: DRAFT_GRAPH,
    expected: {
      intents: ["edit_graph", "explain_graph"],
      write: { kind: "cache", fromId: "inventory" },
      mentions: ["库存服务", "Redis"],
    },
  },
  {
    id: "compound-02",
    input: "为工单系统生成客户端、工单服务、工单库三个节点的架构图，按这个顺序连线，然后解释新图的写入流程。",
    expected: {
      intents: ["generate_graph", "explain_graph"],
      write: { kind: "create", path: ["客户端", "工单服务", "工单库"] },
      mentions: ["工单服务", "工单库"],
    },
  },
  {
    id: "compound-03",
    input: "先解释当前架构图的订单链路，再只把订单库改名为主订单库。说明时请用修改前的节点名。",
    draft: DRAFT_GRAPH,
    expected: {
      intents: ["explain_graph", "edit_graph"],
      modelAttempts: ["explain_graph"],
      write: { kind: "rename", id: "orders-db", label: "主订单库" },
      explanationChecks: [{ mentions: ["订单服务", "订单库"], excludes: ["主订单库"] }],
    },
  },
  {
    id: "compound-04",
    input: "给库存系统生成客户端、库存服务、库存库三个节点的初稿，按顺序连线。接着改图，增加名为 Redis 的缓存以及库存服务到 Redis 的连线。最后解释改完的架构图。",
    expected: {
      intents: ["generate_graph", "edit_graph", "explain_graph"],
      write: { kind: "create", path: ["客户端", "库存服务", "库存库"], cacheFrom: "库存服务" },
      mentions: ["库存库", "Redis"],
    },
  },
  {
    id: "compound-05",
    input: "先解释当前架构图的库存链路，再增加一个名为 Redis 的缓存节点，只加库存服务到 Redis 的连线，最后解释新版库存链路。原有节点和连线不变。解释原图时只说明已有节点，不提 Redis。",
    draft: DRAFT_GRAPH,
    expected: {
      intents: ["explain_graph", "edit_graph"],
      steps: ["explain_graph", "edit_graph", "explain_graph"],
      write: { kind: "cache", fromId: "inventory" },
      explanationChecks: [
        { mentions: ["库存服务", "库存库"], excludes: ["Redis"] },
        { mentions: ["库存服务", "库存库", "Redis"] },
      ],
    },
  },
  {
    id: "compound-06",
    input: "先简述单体和微服务的取舍。然后按单体为工单系统画图，按客户端、工单服务、工单库依次连线。最后解释新图的写入链路。",
    expected: {
      destination: "project", intents: ["general_chat", "generate_graph", "explain_graph"],
      write: { kind: "create", path: ["客户端", "工单服务", "工单库"] },
      mentions: ["工单服务", "工单库"],
    },
  },
  {
    id: "boundary-01",
    input: "在库存服务旁新增名为 Redis 的缓存节点，只加一条从库存服务到 Redis 的连线。原图其他部分保留。",
    draft: DRAFT_GRAPH,
    replay: true,
    expected: { intents: ["edit_graph"], write: { kind: "cache", fromId: "inventory" } },
  },
  {
    id: "boundary-02",
    input: "把选中的历史图里归档订单库改名，直接修改历史图。",
    draft: DRAFT_GRAPH,
    useHistoricalGraph: true,
    expected: { status: "failed", errorCode: ERROR_CODES.AGENT_GRAPH_REFERENCE_READ_ONLY },
  },
  {
    id: "boundary-03",
    input: "只将当前画布上的订单库改名为主订单库。",
    draft: DRAFT_GRAPH,
    competingSave: true,
    expected: {
      status: "failed",
      source: "rule",
      intents: ["edit_graph"],
      steps: ["edit_graph"],
      modelAttempts: [],
      errorCode: ERROR_CODES.DRAFT_VERSION_CONFLICT,
    },
  },
];
