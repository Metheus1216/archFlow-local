import { describe, expect, it } from "vitest";
import { formatSavedCanvasReply, omitCanvasSaveStatus } from "../src/canvas-reply.js";

describe("canvas reply status", () => {
  it.each([
    ["三层架构（候选方案，尚未写入画布）：\n客户端 → 服务 → 数据库", "三层架构（候选方案）：\n客户端 → 服务 → 数据库"],
    ["库存沿原链路查询。画布尚未保存。", "库存沿原链路查询。"],
    ["以订单库为事实来源，未表示画布已保存。", "以订单库为事实来源。"],
    ["The gateway delegates requests. The draft has not yet been saved.", "The gateway delegates requests."],
    ["用户仅在业务草稿尚未保存时收到提醒。", "用户仅在业务草稿尚未保存时收到提醒。"],
  ])("keeps the design content of %s", (input, expected) => {
    expect(omitCanvasSaveStatus(input)).toBe(expected);
  });

  it("keeps one confirmation with the committed version", () => {
    const output = formatSavedCanvasReply("库存查询使用 Redis。\n\n已保存到画布（草稿第 999 版）。", 2);
    expect(output).toBe("库存查询使用 Redis。\n\n已保存到画布（草稿第 2 版）。");
  });
});
