import { describe, expect, it } from "vitest";
import {
  isCacheAdditionDiscussion,
  readCacheAddition,
} from "../src/cache-addition-request.js";

describe("scoped cache addition requests", () => {
  it.each([
    [
      "新增名为 Redis 的缓存节点，只加一条从库存服务到 Redis 的连线。原图其他部分保留。",
      { label: "Redis", source: "库存服务" },
      false,
    ],
    [
      "先解释当前库存图，再新增一个名为「Redis」的缓存节点，只增加库存服务到 Redis 的连线，最后解释新版。原有节点和连线不变。",
      { label: "Redis", source: "库存服务" },
      false,
    ],
    [
      "为库存系统生成客户端、库存服务、库存库的架构图，按顺序连线。接着改图，增加名为 Redis 的缓存以及库存服务到 Redis 的连线，最后解释新版。",
      { label: "Redis", source: "库存服务" },
      true,
    ],
    [
      "新增名为 Redis 的缓存节点，只增加节点 ID inventory 到 Redis 的连线，其他内容保留。",
      { label: "Redis", source: "inventory", sourceById: true },
      false,
    ],
    [
      "只新增名为 Redis 的缓存节点，从库存服务连到 Redis。",
      { label: "Redis", source: "库存服务" },
      false,
    ],
  ] as const)("extracts the explicit requested change from %s", (input, expected, generatesFirst) => {
    expect(readCacheAddition(input)).toMatchObject({
      request: expected,
      generatesFirst,
    });
  });

  it.each([
    "新增名为 Redis 的缓存节点，只把 Redis 和库存服务连起来。原有节点和连线不变。",
    "只新增一个缓存节点，原图其他部分保留。",
    "请只新增名为 Redis 的缓存节点。",
  ])("leaves an incomplete restricted request for clarification (%s)", (input) => {
    expect(readCacheAddition(input)).toMatchObject({ request: undefined });
  });

  it.each([
    "添加 Redis 缓存",
    "如果新增名为 Redis 的缓存节点，只加一条从库存服务到 Redis 的连线，会有什么影响？",
    "请评价‘新增名为 Redis 的缓存节点，只加一条从库存服务到 Redis 的连线’这句话。",
    "不要新增名为 Redis 的缓存节点。",
  ])("does not authorize a graph write from %s", (input) => {
    expect(readCacheAddition(input)).toBeUndefined();
  });

  it("binds each requested explanation to its graph version", () => {
    expect(readCacheAddition(
      "先解读当前图，再新增名为 Redis 的缓存节点，只把 Redis 和库存服务连起来，最后解读新版。原有节点和连线不变。",
    )).toMatchObject({
      explanationInstructions: {
        before: ["先解读当前图"],
        after: ["解读新版"],
      },
    });
  });

  it("applies an explanation note to the named version of the graph", () => {
    expect(readCacheAddition(
      "先解释当前架构图的库存链路，再增加一个名为 Redis 的缓存节点，只加库存服务到 Redis 的连线，最后解释新版库存链路。原有节点和连线不变。解释原图时只说明已有节点，不提 Redis。",
    )).toMatchObject({
      request: { label: "Redis", source: "库存服务" },
      explanationInstructions: {
        before: ["先解释当前架构图的库存链路", "解释原图时只说明已有节点，不提 Redis"],
        after: ["解释新版库存链路"],
      },
    });
  });

  it.each([
    ["如果新增名为 Redis 的缓存节点，只加一条从库存服务到 Redis 的连线，会有什么影响？", "discussion"],
    ["请评价‘新增名为 Redis 的缓存节点，只加一条从库存服务到 Redis 的连线’。", "discussion"],
    ["给订单查询加缓存，好吗？", "discussion"],
    ["不要新增名为 Redis 的缓存节点。", "declined"],
    ["先解释当前图。然后在当前图里不要新增名为 Redis 的缓存节点，只加一条从库存服务到 Redis 的连线。", "declined"],
  ] as const)("identifies non-executable cache language (%s)", (input, expected) => {
    expect(isCacheAdditionDiscussion(input)).toBe(expected);
    expect(readCacheAddition(input)).toBeUndefined();
  });

  it("recognizes a directly quoted cache name with a directional source", () => {
    expect(readCacheAddition(
      "只新增「Redis」缓存节点，只加一条从库存服务到 Redis 的连线，原图其他部分保留。",
    )).toMatchObject({ request: { label: "Redis", source: "库存服务" } });
  });

  it("retains explanation order through source clarifications", () => {
    const input = "先解释当前图，再新增名为 Redis 的缓存节点，只增加一条从库存服务到 Redis 的连线，最后解释新版。";
    const pending = readCacheAddition(input);
    if (!pending) throw new Error("expected a scoped cache request");
    const checkpoint = {
      decision: {
        intents: ["edit_graph" as const],
        rewrittenInput: input,
        complexity: "simple" as const,
        question: null,
        constraintUpdates: {},
      },
      question: "请选择起点。",
      attempts: 1,
      cacheAddition: {
        request: pending.request,
        answerKind: "source" as const,
        generationInstruction: pending.generationInstruction,
        explanationInstructions: pending.explanationInstructions,
      },
    };

    expect(readCacheAddition(input, { checkpoint, answer: "节点 ID inventory" }))
      .toMatchObject({
        request: { label: "Redis", source: "inventory", sourceById: true },
        explanationInstructions: {
          before: ["先解释当前图"],
          after: ["解释新版"],
        },
      });
  });

  it("cancels a scoped operation after an ordinary clarification is declined", () => {
    const input = "新增名为 Redis 的缓存节点，只加一条从库存服务到 Redis 的连线。";
    const request = readCacheAddition(input);
    if (!request) throw new Error("expected a scoped cache request");
    const checkpoint = {
      decision: {
        intents: ["edit_graph" as const],
        rewrittenInput: input,
        complexity: "simple" as const,
        question: "可以开始改图吗？",
        constraintUpdates: {},
      },
      question: "可以开始改图吗？",
      attempts: 1,
      cacheAddition: { request: request.request },
    };

    expect(readCacheAddition(input, { checkpoint, answer: "不用改图" }))
      .toMatchObject({ canceled: true });
  });

  it("cancels a pending write when a clarification replaces it with a graph explanation", () => {
    const input = "先解释当前图，再新增名为 Redis 的缓存节点，只加一条从库存服务到 Redis 的连线，最后解释新版。";
    const request = readCacheAddition(input);
    if (!request) throw new Error("expected a scoped cache request");
    const checkpoint = {
      decision: {
        intents: ["explain_graph" as const, "edit_graph" as const],
        rewrittenInput: input,
        complexity: "complex" as const,
        question: null,
        constraintUpdates: {},
      },
      question: "请确认本轮修改。",
      attempts: 1,
      cacheAddition: { request: request.request },
    };

    expect(readCacheAddition(input, { checkpoint, answer: "不用改图，只解释当前图。" }))
      .toMatchObject({ canceled: true, request: undefined });
  });

  it("rebinds the scoped operation when an ordinary clarification replaces it", () => {
    const input = "新增名为 Redis 的缓存节点，只加一条从库存服务到 Redis 的连线。";
    const request = readCacheAddition(input);
    if (!request) throw new Error("expected a scoped cache request");
    const checkpoint = {
      decision: {
        intents: ["edit_graph" as const],
        rewrittenInput: input,
        complexity: "simple" as const,
        question: "需要确认吗？",
        constraintUpdates: {},
      },
      question: "需要确认吗？",
      attempts: 1,
      cacheAddition: { request: request.request },
    };

    expect(readCacheAddition(input, {
      checkpoint,
      answer: "新增名为 Memcached 的缓存节点，只加一条从库存服务到 Memcached 的连线。",
    })).toMatchObject({ request: { label: "Memcached", source: "库存服务" } });
  });
});
