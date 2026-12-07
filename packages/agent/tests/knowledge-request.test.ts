import { describe, expect, it } from "vitest";
import {
  parseKnowledgeRequest,
  readProjectEvidenceAnswer,
} from "../src/knowledge-request.js";

describe("project knowledge lookup parsing", () => {
  it("keeps project-wide lookups unscoped when the source follows 在", () => {
    expect(parseKnowledgeRequest("请在当前项目资料中查找权限缓存的配置。角色变更后，用户权限缓存是多少秒过期？只使用资料里明确规定的值。"))
      .toMatchObject({ names: [] });
  });

  it("recognizes a project knowledge lookup with the 里 location suffix", () => {
    expect(parseKnowledgeRequest("在项目知识库里查找库存扣减方式。"))
      .toMatchObject({ names: [] });
  });

  it.each([
    ["请在当前项目资料中查看「库存一致性.md」。", "库存一致性.md"],
    ["请在当前项目资料中查看库存一致性.md。", "库存一致性.md"],
  ])("narrows a named project lookup in %s", (input, fileName) => {
    expect(parseKnowledgeRequest(input)?.names).toEqual([fileName]);
  });

  it("preserves a quoted filename that begins with project-source wording", () => {
    expect(parseKnowledgeRequest("请查看「在当前项目资料.md」。")?.names)
      .toEqual(["在当前项目资料.md"]);
  });

  it("preserves 查询 at the start of a filename in a possessive source phrase", () => {
    expect(parseKnowledgeRequest("请按当前项目资料中的查询命令.md回答限制。")?.names)
      .toEqual(["查询命令.md"]);
  });

  it("preserves an unquoted filename beginning with 在 and project-source wording", () => {
    expect(parseKnowledgeRequest("请在当前项目资料中心.md里找说明。")?.names)
      .toEqual(["在当前项目资料中心.md"]);
  });

  it("allows whitespace after 在 in a project-wide locative lookup", () => {
    expect(parseKnowledgeRequest("请在  当前项目资料中查找权限缓存。")?.names)
      .toEqual([]);
  });

  it.each([
    "请根据当前项目资料回答：request-routing-map.png",
    "请根据当前项目资料回答：request-routing-map.md 中明确规定的超时是多少？",
  ])("narrows a named file after a scoped answer command in %s", (input) => {
    expect(parseKnowledgeRequest(input)?.names)
      .toEqual([input.includes(".png") ? "request-routing-map.png" : "request-routing-map.md"]);
  });

  it.each([
    "请基于上一步检索到的项目资料回答这个问题。",
    "请按检索到的项目资料回答库存如何扣减。",
  ])("keeps previously retrieved project material unscoped in %s", (input) => {
    expect(parseKnowledgeRequest(input)?.names).toEqual([]);
  });

  it("returns the exact non-empty tail from an explicit project evidence answer", () => {
    expect(readProjectEvidenceAnswer("请根据当前项目资料回答： request-routing-map.md 中明确规定的超时是多少？ "))
      .toBe("request-routing-map.md 中明确规定的超时是多少？");
  });

  it.each([
    "请根据当前项目资料回答：",
    "请根据当前项目资料回答这个问题。",
    "请基于上一步检索到的项目资料回答：这个问题。",
    "请在当前项目资料中查找权限缓存。",
  ])("does not expose a project evidence answer for %s", (input) => {
    expect(readProjectEvidenceAnswer(input)).toBeNull();
  });
});
