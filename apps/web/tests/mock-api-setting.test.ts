import { afterEach, describe, expect, it, vi } from "vitest";

describe("Web API mode", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  it("defaults to the local formal API when no mode is configured", async () => {
    vi.stubEnv("NODE_ENV", "development");
    vi.stubEnv("MOCK_API", undefined);
    vi.stubEnv("NEXT_PUBLIC_MOCK_API", undefined);
    vi.stubEnv("NEXT_PUBLIC_API_BASE_URL", undefined);
    const { apiPath, FORMAL_API_ENABLED } = await import("../lib/api-client");

    expect(FORMAL_API_ENABLED).toBe(true);
    expect(apiPath("/projects")).toBe("http://localhost:3001/api/v1/projects");
    const { GET } = await import("../app/api/mock/projects/route");
    expect((await GET(new Request("http://localhost:3000/api/mock/projects"))).status).toBe(404);
  });

  it("allows an explicit standalone demo when the formal API URL is blank", async () => {
    vi.stubEnv("MOCK_API", "1");
    vi.stubEnv("NEXT_PUBLIC_MOCK_API", "1");
    vi.stubEnv("NEXT_PUBLIC_API_BASE_URL", "");
    const { apiPath, FORMAL_API_ENABLED } = await import("../lib/api-client");

    expect(FORMAL_API_ENABLED).toBe(false);
    expect(apiPath("/projects")).toBe("/api/mock/projects");
  });

  it("uses a configured formal URL when the demo flag is also present", async () => {
    vi.stubEnv("MOCK_API", "1");
    vi.stubEnv("NEXT_PUBLIC_MOCK_API", "1");
    vi.stubEnv("NEXT_PUBLIC_API_BASE_URL", "https://archflow.example/api/v1");
    const { apiPath } = await import("../lib/api-client");

    expect(apiPath("/projects")).toBe("https://archflow.example/api/v1/projects");
  });

  it("disables Mock mode when a formal URL is configured", async () => {
    vi.stubEnv("MOCK_API", "1");
    vi.stubEnv("NEXT_PUBLIC_MOCK_API", "1");
    vi.stubEnv("NEXT_PUBLIC_API_BASE_URL", "https://archflow.example/api/v1");
    const { MOCK_ENABLED } = await import("../lib/mock-response");

    expect(MOCK_ENABLED).toBe(false);
  });
});
