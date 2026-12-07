import { randomUUID } from "node:crypto";
import { Redis } from "ioredis";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  RateLimitService,
  type RateLimitPolicy,
} from "../src/common/rate-limit/rate-limit.service.js";

const redisUrl = process.env.ARCHFLOW_TEST_REDIS_URL;
const testPolicy: RateLimitPolicy = {
  action: "test",
  userLimit: 3,
  projectLimit: 2,
  ipLimit: 4,
  windowMs: 300,
};

const createIdentity = () => ({
  userUuid: randomUUID(),
  projectUuid: randomUUID(),
  scopeUuid: randomUUID(),
  idempotencyKey: randomUUID(),
  ipAddress: randomUUID(),
});

describe.runIf(Boolean(redisUrl))("Redis-backed rate limits", () => {
  let client: Redis;
  let limiter: RateLimitService;

  beforeAll(async () => {
    const parsedUrl = new URL(redisUrl ?? "redis://localhost/0");
    if (parsedUrl.pathname !== "/13") {
      throw new Error("ARCHFLOW_TEST_REDIS_URL 必须指向专用 Redis DB 13");
    }
    client = new Redis(redisUrl ?? "", {
      lazyConnect: true,
      maxRetriesPerRequest: 1,
    });
    await client.connect();
    limiter = new RateLimitService({ client });
  });

  afterAll(async () => {
    if (!client || client.status !== "ready") return;
    const keys = await client.keys("archflow:rate:v2:{test}:*");
    if (keys.length > 0) await client.del(...keys);
    await client.quit();
  });

  it("enforces user and project limits atomically across concurrent requests", async () => {
    const identity = createIdentity();
    const results = await Promise.all(
      Array.from({ length: 12 }, () =>
        limiter.consume(
          { ...identity, idempotencyKey: randomUUID() },
          testPolicy,
        ),
      ),
    );

    expect(results.filter(({ allowed }) => allowed)).toHaveLength(2);
    expect(results.filter(({ allowed }) => !allowed)).toHaveLength(10);
    expect(
      results
        .filter(({ allowed }) => !allowed)
        .every(({ retryAfterSeconds }) => retryAfterSeconds >= 1),
    ).toBe(true);
  });

  it("resets a fixed-window quota after its Redis expiry", async () => {
    const identity = createIdentity();
    const oneRequestPolicy = {
      ...testPolicy,
      userLimit: 1,
      projectLimit: 1,
      windowMs: 100,
    };

    await expect(
      limiter.consume(identity, oneRequestPolicy),
    ).resolves.toMatchObject({ allowed: true });
    await expect(
      limiter.consume(
        { ...identity, idempotencyKey: randomUUID() },
        oneRequestPolicy,
      ),
    ).resolves.toMatchObject({ allowed: false });
    await new Promise((resolve) => setTimeout(resolve, 150));
    await expect(
      limiter.consume(
        { ...identity, idempotencyKey: randomUUID() },
        oneRequestPolicy,
      ),
    ).resolves.toMatchObject({ allowed: true });
  });

  it("applies a user quota across multiple projects", async () => {
    const userUuid = randomUUID();
    const policy = { ...testPolicy, userLimit: 2, projectLimit: 10 };
    const results = await Promise.all(
      Array.from({ length: 4 }, () =>
        limiter.consume(
          { ...createIdentity(), userUuid, projectUuid: randomUUID() },
          policy,
        ),
      ),
    );

    expect(results.filter(({ allowed }) => allowed)).toHaveLength(2);
    expect(results.filter(({ allowed }) => !allowed)).toHaveLength(2);
  });

  it("applies an IP quota across multiple users", async () => {
    const ipAddress = "203.0.113.42";
    const policy = {
      ...testPolicy,
      userLimit: 10,
      projectLimit: 10,
      ipLimit: 2,
    };
    const results = await Promise.all(
      Array.from({ length: 4 }, () =>
        limiter.consume({ ...createIdentity(), ipAddress }, policy),
      ),
    );

    expect(results.filter(({ allowed }) => allowed)).toHaveLength(2);
    expect(results.filter(({ allowed }) => !allowed)).toHaveLength(2);
  });

  it("does not charge the IP quota when a user quota rejects the request", async () => {
    const ipAddress = randomUUID();
    const firstIdentity = {
      ...createIdentity(),
      ipAddress,
    };
    const policy = {
      ...testPolicy,
      userLimit: 1,
      projectLimit: 10,
      ipLimit: 3,
    };

    await expect(limiter.consume(firstIdentity, policy)).resolves.toMatchObject(
      { allowed: true },
    );
    await expect(
      limiter.consume(
        { ...firstIdentity, idempotencyKey: randomUUID() },
        policy,
      ),
    ).resolves.toMatchObject({ allowed: false });
    await expect(
      limiter.consume(
        { ...firstIdentity, idempotencyKey: randomUUID() },
        policy,
      ),
    ).resolves.toMatchObject({ allowed: false });

    await expect(
      limiter.consume({ ...createIdentity(), ipAddress }, policy),
    ).resolves.toMatchObject({ allowed: true });
  });

  it("keeps the last shared IP slot available while another user is rejected", async () => {
    const firstIdentity = createIdentity();
    const policy = { ...testPolicy, userLimit: 1, ipLimit: 2, windowMs: 5_000 };
    await expect(limiter.consume(firstIdentity, policy)).resolves.toMatchObject({
      allowed: true,
    });

    const [rejected, admitted] = await Promise.all([
      limiter.consume({ ...firstIdentity, idempotencyKey: randomUUID() }, policy),
      limiter.consume({ ...createIdentity(), ipAddress: firstIdentity.ipAddress }, policy),
    ]);

    expect(rejected.allowed).toBe(false);
    expect(admitted.allowed).toBe(true);
  });

  it("does not charge a repeated idempotency key more than once", async () => {
    const identity = {
      userUuid: randomUUID(),
      projectUuid: randomUUID(),
      scopeUuid: randomUUID(),
      idempotencyKey: randomUUID(),
      ipAddress: randomUUID(),
    };
    const oneRequestPolicy = { ...testPolicy, userLimit: 1, projectLimit: 1 };

    const duplicates = await Promise.all(
      Array.from({ length: 8 }, () =>
        limiter.consume(identity, oneRequestPolicy),
      ),
    );
    expect(duplicates.every(({ allowed }) => allowed)).toBe(true);
    await expect(
      limiter.consume(
        { ...identity, idempotencyKey: randomUUID() },
        oneRequestPolicy,
      ),
    ).resolves.toMatchObject({ allowed: false });
  });
});
