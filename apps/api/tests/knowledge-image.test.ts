import sharp from "sharp";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetEnvCache } from "../src/config/env.js";
import {
  captionKnowledgeImage,
  createConfiguredVisionCaptioner,
  prepareKnowledgeImage,
  validateKnowledgeImage,
} from "../src/modules/knowledge/knowledge-vision.js";

beforeEach(() => {
  vi.stubEnv("OPENAI_API_KEY", "chat-key");
  vi.stubEnv("OPENAI_BASE_URL", "http://127.0.0.1:11434/v1");
  vi.stubEnv("OPENAI_VISION_MODEL", "deepseek-flash");
  vi.stubEnv("OPENAI_VISION_API_KEY", "");
  vi.stubEnv("OPENAI_VISION_BASE_URL", "");
  vi.stubEnv("OPENAI_VISION_TIMEOUT_MS", "");
  resetEnvCache();
});

afterEach(() => {
  vi.unstubAllEnvs();
  resetEnvCache();
});

describe("knowledge image preparation", () => {
  it("normalizes valid content into a bounded JPEG data URL", async () => {
    const original = await sharp({
      create: {
        width: 3200,
        height: 2400,
        channels: 4,
        background: { r: 20, g: 40, b: 60, alpha: 0.5 },
      },
    }).png().toBuffer();

    const prepared = await prepareKnowledgeImage(original, "image/png");
    const encoded = prepared.dataUrl.slice(prepared.dataUrl.indexOf(",") + 1);
    const outbound = Buffer.from(encoded, "base64");
    const metadata = await sharp(outbound).metadata();

    expect(prepared.dataUrl.startsWith("data:image/jpeg;base64,")).toBe(true);
    expect(Math.max(metadata.width ?? 0, metadata.height ?? 0)).toBeLessThanOrEqual(2048);
    expect(outbound.byteLength).toBeLessThanOrEqual(4 * 1024 * 1024);
  });

  it("rejects content whose detected format does not match its stored MIME type", async () => {
    const jpeg = await sharp({
      create: {
        width: 10,
        height: 10,
        channels: 3,
        background: { r: 0, g: 0, b: 0 },
      },
    }).jpeg().toBuffer();

    await expect(validateKnowledgeImage(jpeg, "image/png")).rejects.toThrow(
      "图片内容损坏或与扩展名不一致，请重新上传。",
    );
  });

  it("validates images without creating a Vision payload for the unconfigured fallback", async () => {
    const png = await sharp({
      create: {
        width: 3000,
        height: 2000,
        channels: 4,
        background: { r: 10, g: 20, b: 30, alpha: 0.4 },
      },
    }).png().toBuffer();

    await expect(validateKnowledgeImage(png, "image/png")).resolves.toEqual({
      format: "png",
      width: 3000,
      height: 2000,
    });
  });

  it("turns the validated caption into one embeddable knowledge chunk", async () => {
    const image = await sharp({
      create: {
        width: 20,
        height: 10,
        channels: 3,
        background: { r: 255, g: 255, b: 255 },
      },
    }).png().toBuffer();
    const captioner = vi.fn().mockResolvedValue({
      summary: "订单 API 连接订单数据库。",
      visibleText: ["订单 API", "订单数据库"],
      observations: ["两个方框之间有一条箭头。"],
      uncertainties: [],
    });
    const embed = vi.fn().mockResolvedValue([[0.5, 0.25]]);

    await expect(captionKnowledgeImage({
      bytes: image,
      mimeType: "image/png",
      fileName: "订单架构.png",
      captioner,
      embed,
    })).resolves.toEqual({
      content: "订单 API 连接订单数据库。\n可见文字：订单 API；订单数据库\n可见细节：两个方框之间有一条箭头。",
      vector: [0.5, 0.25],
      caption: {
        summary: "订单 API 连接订单数据库。",
        visibleText: ["订单 API", "订单数据库"],
        observations: ["两个方框之间有一条箭头。"],
        uncertainties: [],
      },
    });
    expect(captioner.mock.calls[0]?.[0]).toMatchObject({
      fileName: "订单架构.png",
      dataUrl: expect.stringMatching(/^data:image\/jpeg;base64,/),
    });
    expect(embed).toHaveBeenCalledWith([
      "订单 API 连接订单数据库。\n可见文字：订单 API；订单数据库\n可见细节：两个方框之间有一条箭头。",
    ], undefined);
  });
});

describe("vision provider configuration", () => {
  it("reuses the Chat credential when Vision uses the same endpoint", () => {
    expect(createConfiguredVisionCaptioner()).not.toBeNull();
  });

  it("does not send the Chat credential to a separately configured endpoint", () => {
    vi.stubEnv("OPENAI_VISION_BASE_URL", "https://vision.example/v1");
    resetEnvCache();

    expect(createConfiguredVisionCaptioner()).toBeNull();
  });
});
