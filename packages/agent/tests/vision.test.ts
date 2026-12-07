import { ImageCaption } from "@arch-flow/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createOpenAIVisionCaptioner } from "../src/index.js";

const providerResponse = (content: unknown) => Response.json({
  id: "caption-1",
  object: "chat.completion",
  created: 1,
  model: "vision-test",
  choices: [{
    index: 0,
    finish_reason: "stop",
    message: { role: "assistant", content: JSON.stringify(content) },
  }],
});

afterEach(() => vi.unstubAllGlobals());

describe("OpenAI-compatible vision captioning", () => {
  it("sends the bounded internal image and validates a grounded structured caption", async () => {
    const expected = ImageCaption.parse({
      summary: "一张订单系统架构图。",
      visibleText: ["订单 API", "PostgreSQL"],
      observations: ["订单 API 通过箭头连接 PostgreSQL。"],
      uncertainties: [],
    });
    const providerRequest = vi.fn<typeof fetch>(async () => providerResponse(expected));
    vi.stubGlobal("fetch", providerRequest);
    const caption = createOpenAIVisionCaptioner({
      apiKey: "vision-test-key",
      baseURL: "https://vision.example/v1",
      model: "vision-test",
      timeoutMs: 12_000,
    });

    await expect(caption({
      dataUrl: "data:image/jpeg;base64,AQID",
      fileName: "订单架构.png",
    })).resolves.toEqual(expected);

    const request = JSON.parse(String(providerRequest.mock.calls[0]?.[1]?.body)) as {
      model: string;
      response_format: { type: string };
      messages: Array<{ content: unknown }>;
    };
    expect(request.model).toBe("vision-test");
    expect(request.response_format).toEqual({ type: "json_object" });
    expect(request.messages[1]?.content).toEqual([
      { type: "text", text: "文件名：订单架构.png" },
      { type: "image_url", image_url: { url: "data:image/jpeg;base64,AQID" } },
    ]);
  });

  it("rejects provider output that does not satisfy the shared caption contract", async () => {
    vi.stubGlobal("fetch", vi.fn<typeof fetch>(async () => providerResponse({
      summary: "",
      visibleText: [],
      observations: [],
      uncertainties: [],
    })));
    const caption = createOpenAIVisionCaptioner({
      apiKey: "vision-test-key",
      model: "vision-test",
    });

    await expect(caption({
      dataUrl: "data:image/jpeg;base64,AQID",
      fileName: "empty.png",
    })).rejects.toMatchObject({ code: "AGENT_INVALID_RESPONSE" });
  });
});
