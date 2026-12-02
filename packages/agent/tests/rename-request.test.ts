import { describe, expect, it } from "vitest";
import {
  cancelsRename,
  needsRenameConfirmation,
  parseRenameLabel,
  parseRenameRequest,
  parseRenameTarget,
} from "../src/rename-request.js";

describe("Canvas rename requests", () => {
  it.each([
    ["把订单库改名为主订单库。", { target: "订单库", newLabel: "主订单库" }],
    ["只将当前画布上的订单库改名为主订单库。", { target: "订单库", newLabel: "主订单库" }],
    ["只把订单库的标签更新为主订单库", { target: "订单库", newLabel: "主订单库" }],
    [
      "只把当前图中节点 orders-db 的标签从订单库改为主订单库，其他节点和连线保持原样。",
      { target: "orders-db", byId: true, expectedLabel: "订单库", newLabel: "主订单库" },
    ],
    [
      "按刚才说的，只把那个库改名为库存主库。",
      { target: "那个库", newLabel: "库存主库" },
    ],
    ["把订单库改名，其他全部保留", { target: "订单库" }],
    ["把订单库改名为文档里推荐的名字", { target: "订单库" }],
    ["把订单库改名为一个更合适的名称", { target: "订单库" }],
    ["把节点 orders-db 的标签从「」改为主订单库", {}],
    ["只改名为新名称。", { newLabel: "新名称" }],
    ["把订单库改名为「主订单库」吧，谢谢。", { target: "订单库", newLabel: "主订单库" }],
    ["把订单库改名为主订单库还是备用库", { target: "订单库" }],
    ["把订单库改名为主订单库或备用库", { target: "订单库" }],
    ["把订单库改名为主订单库，或者叫备用库", { target: "订单库" }],
    [
      "请把「旧，节点改名为备份」改名为『新的，图并删除』。",
      { target: "旧，节点改名为备份", byId: false, newLabel: "新的，图并删除" },
    ],
    [
      'Rename "Orders DB" to "Primary DB, v2".',
      { target: "Orders DB", byId: false, newLabel: "Primary DB, v2" },
    ],
  ] as const)("extracts one direct command from %s", (input, expected) => {
    expect(parseRenameRequest(input)).toEqual({
      request: expected,
      standalone: true,
      allowsGenerationBefore: false,
    });
  });

  it.each([
    [
      "先解释当前架构图的订单链路，再只把订单库改名为主订单库。说明时请用修改前的节点名。",
      false, ["先解释当前架构图的订单链路"], [], [],
    ],
    ["把订单库改名为主订单库然后解释新版", false, [], [], ["解释新版"]],
    [
      "先只解释当前图里的「订单，历史链路」，把订单库改名为主订单库，最后用新名字解释新版",
      false, ["先只解释当前图里的「订单，历史链路」"], [], ["最后用新名字解释新版"],
    ],
    ["先生成订单系统架构图，再把订单库改名为主订单库，最后解释新版。", true, [], [], ["解释新版"]],
    [
      "先生成订单系统架构图，再解释刚生成的图，最后把订单库改名为主订单库",
      true, [], ["解释刚生成的图"], [],
    ],
    ["先解释如何生成架构图，再把订单库改名为主订单库。", false, ["先解释如何生成架构图"], [], []],
  ] as const)(
    "keeps the other requested steps in %s",
    (input, allowsGenerationBefore, before, between, after) => {
      expect(parseRenameRequest(input)).toEqual({
        request: { target: "订单库", newLabel: "主订单库" },
        standalone: false,
        allowsGenerationBefore,
        explanationOrder: { beforeFirstWrite: before.length > 0, afterLastWrite: after.length > 0 },
        explanationInstructions: { before, between, after },
      });
    },
  );

  it.each([
    "把订单库改名为主订单库并删除库存库",
    "把订单库改名为主订单库，另外新增 Redis",
    "把订单库改名为主订单库，再把库存库改名为库存主库",
    "把订单库改名为主订单库，其余名字保留，顺手删掉用户库",
    "把订单库改名为主订单库，库存库也改名为库存主库",
    "把订单库改名为主订单库顺带删除用户库",
    "把订单库改名为主订单库，然后重新生成架构图",
  ])("requires clarification instead of accepting only the rename in %s", (input) => {
    expect(parseRenameRequest(input)).toEqual({
      request: {},
      standalone: false,
      allowsGenerationBefore: false,
    });
  });

  it.each([
    "不要把订单库改名为主订单库。",
    "把订单库不要改名为主订单库。",
    "示例：把订单库改名为主订单库。",
    "翻译「把订单库改名为主订单库」",
    "请说说『把订单库改名为主订单库。再把其他库改名为临时库。』这条指令",
    "请解释以下命令，把订单库改名为主订单库。",
    "```text\n把订单库改名为主订单库\n```",
    "如果把订单库改名为主订单库，会有什么影响？",
    "把订单库改名为主订单库会怎样？",
    "假设先测试，再把订单库改名为主订单库。",
    "把订单库改名为主订单库，会有风险吗？",
    "把订单库改名为主订单库会怎么样。",
    "把订单库改名为主订单库，先别改了。",
    "把订单库改名为主订单库，撤销。",
    "把订单库改名为主订单库，不要保存。",
    "先让我确认，再把订单库改名为主订单库。",
    "把订单库改名为主订单库吗？",
    "Rename the DB to Primary DB?",
  ])("does not authorize canvas edits from %s", (input) => {
    expect(parseRenameRequest(input)).toBeNull();
  });

  it.each([
    ["orders-db", { target: "orders-db" }],
    ["节点 ID：orders-db", { target: "orders-db", byId: true }],
    ["「订单，历史库」", { target: "订单，历史库", byId: false }],
    ["节点 `orders-db`", { target: "orders-db", byId: true }],
    ["不要改了", {}],
    ["把订单库改名为主订单库", {}],
  ] as const)("reads target-only clarification %s", (input, expected) => {
    expect(parseRenameTarget(input)).toEqual(expected);
  });

  it.each([
    ["画布上的存储", "画布上的存储"],
    ["「ＡＢＣ，仓库」", "ＡＢＣ，仓库"],
    ["确认", undefined],
    ["「确认」", "确认"],
    ["主订单库或者备用库", undefined],
    ["不用改", undefined],
    ["撤销", undefined],
    ["no", undefined],
    ["把订单库改名为主订单库", undefined],
  ] as const)("reads the literal name in clarification %s", (input, expected) => {
    expect(parseRenameLabel(input)).toBe(expected);
  });

  it.each([
    ["给库存服务加 Redis 缓存，保留订单库，不要改名。", false],
    ["在库存服务旁新增 Redis，其他节点不要改名。", false],
    ["新增名字为「运行时改名服务」的节点。", false],
    ["如果把订单库改名为主订单库，会有什么影响？", true],
    ["给订单库改个名字。", true],
    ["给订单库换一个名字。", true],
    ["只给库存服务加缓存。", false],
    ["不要改名。", true],
  ] as const)("determines if a model-selected edit requires confirmation for %s", (input, expected) => {
    expect(needsRenameConfirmation(input)).toBe(expected);
  });

  it.each([
    ["取消", true],
    ["算了", true],
    ["先不改了", true],
    ["先别把订单库改名", true],
    ["现在只解释，不改名了", true],
    ["「算了」", false],
    ["把订单库改名为『不要改名』", false],
    ["把订单库改名为主订单库，别改其他节点。", false],
  ] as const)("reads an explicit cancellation from %s", (input, expected) => {
    expect(cancelsRename(input)).toBe(expected);
  });
});
