export type RagEvaluationFixture = {
  id: string;
  fileName: string;
  content: string;
  fileType?: "text" | "image";
};

export type RagPositiveCase = {
  id: string;
  query: string;
  fixtureId: string;
  factGroups: string[][];
};

export type RagNegativeCase = {
  id: string;
  query: string;
  domain: "unrelated" | "adjacent";
};

export const RAG_EVALUATION_FIXTURES: RagEvaluationFixture[] = [
  {
    id: "order-flow",
    fileName: "订单流程.md",
    content:
      "订单服务接收客户端请求，查询库存服务确认库存，再写入订单数据库并返回订单号。",
  },
  {
    id: "payment-callback",
    fileName: "支付回调.md",
    content:
      "支付服务接收支付平台回调，校验签名后更新支付状态，并通知订单服务完成履约。",
  },
  {
    id: "inventory-consistency",
    fileName: "库存一致性.md",
    content:
      "库存服务使用数据库事务扣减库存，失败时回滚，避免并发下出现超卖。",
  },
  {
    id: "deployment",
    fileName: "部署运维.md",
    content:
      "部署环境使用 Docker Compose 编排 API、PostgreSQL 和 Redis，发布前执行数据库迁移。",
  },
  {
    id: "team-collaboration",
    fileName: "团队协作.md",
    content: "团队通过代码评审和迭代计划协作，服务负责人维护接口变更记录。",
  },
  {
    id: "markdown-ttl",
    fileName: "edge-cache-policy.md",
    content:
      "# 商品缓存配置\n商品查询缓存 TTL 是 47 秒。超过该值应由业务服务重新查询数据库。",
  },
  {
    id: "image-file-name",
    fileName: "request-routing-map.png",
    content:
      "A simple left-to-right flow diagram with three labeled boxes connected by arrows: Request Intake, TUNDRA RELAY, and Event Store.\n可见文字：Request Intake；TUNDRA RELAY；Event Store\n可见细节：The diagram contains three rounded rectangular boxes arranged horizontally.",
    fileType: "image",
  },
];

export const RAG_POSITIVE_CASES: RagPositiveCase[] = [
  {
    id: "order-flow",
    query: "订单请求如何读取库存并写入订单",
    fixtureId: "order-flow",
    factGroups: [["库存"], ["订单数据库"], ["订单号"]],
  },
  {
    id: "payment-callback",
    query: "支付平台通知后如何更新支付状态",
    fixtureId: "payment-callback",
    factGroups: [["校验签名", "签名校验"], ["支付状态"], ["订单服务"]],
  },
  {
    id: "inventory-consistency",
    query: "如何避免并发扣库存导致超卖",
    fixtureId: "inventory-consistency",
    factGroups: [["事务"], ["回滚"], ["超卖"]],
  },
  {
    id: "deployment",
    query: "API、数据库和 Redis 如何部署",
    fixtureId: "deployment",
    factGroups: [["Docker Compose"], ["PostgreSQL"], ["Redis"], ["迁移"]],
  },
  {
    id: "markdown-ttl",
    query: "edge-cache-policy.md 中的商品缓存 TTL 是多少",
    fixtureId: "markdown-ttl",
    factGroups: [["47 秒", "47秒"]],
  },
  {
    id: "image-file-name",
    query: "request-routing-map.png",
    fixtureId: "image-file-name",
    factGroups: [["Request Intake"], ["TUNDRA RELAY"], ["Event Store"]],
  },
];

export const RAG_NEGATIVE_CASES: RagNegativeCase[] = [
  {
    id: "pet-clinic",
    query: "宠物医院如何安排疫苗提醒和病历归档",
    domain: "unrelated",
  },
  {
    id: "ancient-poetry",
    query: "唐诗中的边塞意象有哪些常见表现手法",
    domain: "unrelated",
  },
  {
    id: "campus-schedule",
    query: "大学排课如何避免教师和教室时间冲突",
    domain: "unrelated",
  },
  {
    id: "account-lockout",
    query: "用户连续登录失败后如何解锁账号",
    domain: "adjacent",
  },
  {
    id: "message-retention",
    query: "Kafka 消息保留时间和日志压缩应该怎样配置",
    domain: "adjacent",
  },
  {
    id: "refund-policy",
    query: "退款申请需要哪些审批材料和财务凭证",
    domain: "adjacent",
  },
  {
    id: "cache-invalidation",
    query: "用户权限缓存应该在角色变更后多久失效",
    domain: "adjacent",
  },
  {
    id: "api-rate-limit",
    query: "API 网关如何按租户配置限流和突发流量",
    domain: "adjacent",
  },
  {
    id: "database-backup",
    query: "PostgreSQL 备份文件应该保留多少天",
    domain: "adjacent",
  },
  {
    id: "event-store-retention",
    query: "事件存储中的审计记录应当保留多久",
    domain: "adjacent",
  },
  {
    id: "request-routing-timeout",
    query: "请求路由服务的上游超时应该设置为多少秒",
    domain: "adjacent",
  },
  {
    id: "message-retry",
    query: "消息队列消费失败后如何配置重试和死信队列",
    domain: "adjacent",
  },
];

export const RAG_NO_EVIDENCE_ANSWER =
  "当前项目没有检索到可引用的资料。你可以上传并解析相关文档后再试。";

export const createRagAnswerInput = (query: string): string =>
  `请根据当前项目资料回答：${query}`;

export const parseRagEvaluationDatabaseName = (
  databaseUrl: string,
): string => {
  const parsed = new URL(databaseUrl);
  return decodeURIComponent(parsed.pathname.replace(/^\/+/, ""));
};

export const validateLocalRagEmbeddingUrl = (baseUrl: string): void => {
  const parsed = new URL(baseUrl);
  if (
    parsed.protocol !== "http:" ||
    !["127.0.0.1", "localhost", "[::1]"].includes(parsed.hostname)
  ) {
    throw new Error(
      "ARCHFLOW_RAG_EVAL_BASE_URL 只允许本机回环地址上的 HTTP Ollama 服务",
    );
  }
};
