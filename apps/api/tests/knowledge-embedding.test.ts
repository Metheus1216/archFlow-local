import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { resetEnvCache } from "../src/config/env.js";
import { createConfiguredEmbedding } from "../src/modules/knowledge/knowledge-embedding.js";

beforeEach(() => {
  vi.stubEnv("OPENAI_API_KEY", "");
  vi.stubEnv("OPENAI_BASE_URL", "");
  vi.stubEnv("OPENAI_EMBEDDING_API_KEY", "local-ollama");
  vi.stubEnv("OPENAI_EMBEDDING_BASE_URL", "http://127.0.0.1:11434/v1");
  vi.stubEnv("OPENAI_EMBEDDING_MODEL", "qwen3-embedding:4b");
  vi.stubEnv("OPENAI_EMBEDDING_REQUEST_DIMENSIONS", "true");
  vi.stubEnv("OPENAI_EMBEDDING_TIMEOUT_MS", "60000");
  resetEnvCache();
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  resetEnvCache();
});

it("requests fixed-schema embedding dimensions from the configured compatible provider", async () => {
  const responseData = {
    object: "list",
    model: "qwen3-embedding:4b",
    data: [{ object: "embedding", index: 0, embedding: Array.from({ length: 1536 }, () => 0.25) }],
    usage: { prompt_tokens: 3, total_tokens: 3 },
  };
  const providerRequest = vi.fn<typeof fetch>(async () => Response.json(responseData));
  vi.stubGlobal("fetch", providerRequest);
  const embed = createConfiguredEmbedding();
  if (!embed) throw new Error("Fixture embedding settings did not create an adapter");

  const [vector] = await embed(["订单服务从 API 读取订单"]);

  expect(JSON.parse(String(providerRequest.mock.calls[0]?.[1]?.body))).toMatchObject({
    model: "qwen3-embedding:4b",
    dimensions: 1536,
    input: ["订单服务从 API 读取订单"],
  });
  expect(vector).toHaveLength(1536);
  expect(vector?.every(Number.isFinite)).toBe(true);
});
