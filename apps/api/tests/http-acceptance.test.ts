import "reflect-metadata";
import { randomUUID } from "node:crypto";
import type { INestApplication } from "@nestjs/common";
import {
  ConversationEntity,
  MessageEntity,
  RunEntity,
  UserEntity,
  createDataSource,
} from "@arch-flow/db";
import {
  AccessTokenResult,
  ApiResponseSchema,
  AuthResult,
  Conversation,
  ERROR_CODES,
  FILE_UPLOAD_MAX_BYTES,
  Project,
  SaveDraftResult,
  parseSseData,
} from "@arch-flow/shared";
import request, { type Response as SupertestResponse } from "supertest";
import { In } from "typeorm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { createApiApplication } from "../src/bootstrap.js";
import {
  ANSWER_RATE_LIMIT,
  MESSAGE_RATE_LIMIT,
} from "../src/common/rate-limit/authenticated-rate-limit.guard.js";
import { RateLimitService } from "../src/common/rate-limit/rate-limit.service.js";
import { resetEnvCache } from "../src/config/env.js";
import { DatabaseService } from "../src/database/database.service.js";
import { RedisService } from "../src/infra/redis.service.js";

vi.mock("node:process", async (importOriginal) => ({
  ...await importOriginal<typeof import("node:process")>(),
  loadEnvFile: () => undefined,
}));

const databaseUrl = process.env.ARCHFLOW_HTTP_TEST_DATABASE_URL;
const redisUrl = process.env.ARCHFLOW_HTTP_TEST_REDIS_URL;
const suiteEnabled = Boolean(databaseUrl && redisUrl);
const webOrigin = "http://localhost:3000";
const runMarker = randomUUID();
const ownerEmail = `http-owner-${runMarker}@archflow.test`;
const visitorEmail = `http-visitor-${runMarker}@archflow.test`;
const password = "acceptance-123";

const CurrentDatabaseRow = z.object({ current_database: z.string() });
const ErrorEnvelope = ApiResponseSchema(z.null());

const requireConfiguredServices = (): void => {
  const parsedDatabaseUrl = new URL(
    databaseUrl ?? "postgres://invalid/invalid",
  );
  const parsedRedisUrl = new URL(redisUrl ?? "redis://invalid/0");
  const databaseName = decodeURIComponent(parsedDatabaseUrl.pathname.slice(1));

  if (
    !databaseName ||
    !["postgres:", "postgresql:"].includes(parsedDatabaseUrl.protocol)
  ) {
    throw new Error(
      "ARCHFLOW_HTTP_TEST_DATABASE_URL 必须指向明确的 PostgreSQL 数据库",
    );
  }
  if (!["redis:", "rediss:"].includes(parsedRedisUrl.protocol)) {
    throw new Error("ARCHFLOW_HTTP_TEST_REDIS_URL 必须是 Redis URL");
  }
};

const configureTestEnvironment = (): void => {
  process.env.NODE_ENV = "test";
  process.env.DATABASE_URL = databaseUrl;
  process.env.REDIS_URL = redisUrl;
  process.env.JWT_SECRET = "archflow-http-acceptance-secret-2026";
  process.env.WEB_ORIGIN = webOrigin;
  process.env.OPENAI_API_KEY = "";
  process.env.OPENAI_BASE_URL = "";
  process.env.OPENAI_MODEL = "";
  process.env.OPENAI_EMBEDDING_API_KEY = "";
  process.env.OPENAI_EMBEDDING_BASE_URL = "";
  process.env.OPENAI_EMBEDDING_MODEL = "";
  process.env.MINIO_ENDPOINT = "127.0.0.1";
  process.env.MINIO_PORT = "1";
  process.env.MINIO_USE_SSL = "false";
  process.env.MINIO_ACCESS_KEY = "http-acceptance";
  process.env.MINIO_SECRET_KEY = "http-acceptance";
  process.env.MINIO_BUCKET = `archflow-http-acceptance-${runMarker}`;
  resetEnvCache();
};

const migrateIsolatedDatabase = async (): Promise<void> => {
  const dataSource = createDataSource(databaseUrl ?? "");
  await dataSource.initialize();
  try {
    const rows = z
      .array(CurrentDatabaseRow)
      .parse(await dataSource.query("SELECT current_database()"));
    const configuredName = decodeURIComponent(
      new URL(databaseUrl ?? "").pathname.slice(1),
    );
    expect(rows[0]?.current_database).toBe(configuredName);
    await dataSource.runMigrations();
  } finally {
    await dataSource.destroy();
  }
};

const refreshCookie = (response: SupertestResponse): string => {
  const values = z
    .array(z.string())
    .min(1)
    .parse(response.headers["set-cookie"]);
  const cookie = values.find((value) => value.startsWith("refreshToken="));
  if (!cookie) throw new Error("响应没有 refreshToken Cookie");
  return cookie.split(";", 1)[0] ?? "";
};

const expectRefreshCookiePolicy = (response: SupertestResponse): string => {
  const values = z
    .array(z.string())
    .min(1)
    .parse(response.headers["set-cookie"]);
  const cookie = values.find((value) => value.startsWith("refreshToken="));
  expect(cookie).toMatch(/; Path=\/api\/v1\/auth(?:;|$)/i);
  expect(cookie).toMatch(/; HttpOnly(?:;|$)/i);
  expect(cookie).toMatch(/; Secure(?:;|$)/i);
  expect(cookie).toMatch(/; SameSite=Lax(?:;|$)/i);
  return refreshCookie(response);
};

const bearer = (accessToken: string): string => `Bearer ${accessToken}`;

describe.runIf(suiteEnabled)("formal Nest HTTP acceptance", () => {
  let app: INestApplication;
  let ownerAccessToken = "";
  let visitorAccessToken = "";
  let ownerProjectId = "";
  let ownerConversationId = "";

  beforeAll(async () => {
    requireConfiguredServices();
    configureTestEnvironment();
    await migrateIsolatedDatabase();
    app = await createApiApplication({
      webOrigin,
      enableShutdownHooks: false,
    });
    await app.init();
  }, 30_000);

  afterAll(async () => {
    if (!app) return;

    const database = app.get(DatabaseService).dataSource;
    const users = await database.getRepository(UserEntity).findBy({
      email: In([ownerEmail, visitorEmail]),
    });
    const redis = app.get(RedisService).client;
    const keys = (
      await Promise.all(
        users.map(({ uuid }) => redis.keys(`archflow:auth:{${uuid}}:*`)),
      )
    ).flat();
    if (keys.length > 0) await redis.del(...keys);
    if (users.length > 0) {
      await database.getRepository(UserEntity).delete({
        email: In([ownerEmail, visitorEmail]),
      });
    }
    await app.close();
  }, 20_000);

  it("registers, logs in, and rotates an HttpOnly refresh cookie through the real HTTP pipeline", async () => {
    const traceId = `http-register-${runMarker}`;
    const registration = await request(app.getHttpServer())
      .post("/api/v1/auth/register")
      .set("Origin", webOrigin)
      .set("X-Request-Id", traceId)
      .set("Idempotency-Key", randomUUID())
      .send({ username: "HTTP Owner", email: ownerEmail, password })
      .expect(201);
    const registered = ApiResponseSchema(AuthResult).parse(registration.body);
    expect(registered).toMatchObject({
      code: ERROR_CODES.OK,
      message: "ok",
      traceId,
      data: { user: { email: ownerEmail } },
    });
    expect(registration.headers["x-trace-id"]).toBe(traceId);
    expect(registered.data).not.toBeNull();
    expect(registered.data).not.toHaveProperty("refreshToken");
    expectRefreshCookiePolicy(registration);

    const login = await request(app.getHttpServer())
      .post("/api/v1/auth/login")
      .set("Origin", webOrigin)
      .send({ email: ownerEmail, password })
      .expect(200);
    const loggedIn = ApiResponseSchema(AuthResult).parse(login.body);
    const loginCookie = expectRefreshCookiePolicy(login);
    expect(loggedIn.data).not.toBeNull();

    const refreshedResponse = await request(app.getHttpServer())
      .post("/api/v1/auth/refresh")
      .set("Origin", webOrigin)
      .set("Cookie", loginCookie)
      .expect(200);
    const refreshed = ApiResponseSchema(AccessTokenResult).parse(
      refreshedResponse.body,
    );
    const rotatedCookie = expectRefreshCookiePolicy(refreshedResponse);
    expect(rotatedCookie).not.toBe(loginCookie);
    expect(refreshed.data).not.toBeNull();
    ownerAccessToken = refreshed.data?.accessToken ?? "";
  });

  it("accepts bearer authentication and rejects the same access token in the query string", async () => {
    const authenticated = await request(app.getHttpServer())
      .get("/api/v1/auth/me")
      .set("Authorization", bearer(ownerAccessToken))
      .expect(200);
    const owner = ApiResponseSchema(AuthResult.shape.user).parse(
      authenticated.body,
    );
    expect(owner.data?.email).toBe(ownerEmail);
    expect(authenticated.headers["x-trace-id"]).toBe(owner.traceId);

    const queryToken = await request(app.getHttpServer())
      .get("/api/v1/auth/me")
      .query({ access_token: ownerAccessToken })
      .expect(401);
    const error = ErrorEnvelope.parse(queryToken.body);
    expect(error).toMatchObject({
      code: ERROR_CODES.TOKEN_MISSING,
      data: null,
    });
    expect(queryToken.headers["x-trace-id"]).toBe(error.traceId);
  });

  it("hides projects and conversations from another authenticated owner", async () => {
    const visitorRegistration = await request(app.getHttpServer())
      .post("/api/v1/auth/register")
      .set("Origin", webOrigin)
      .set("Idempotency-Key", randomUUID())
      .send({ username: "HTTP Visitor", email: visitorEmail, password })
      .expect(201);
    const visitor = ApiResponseSchema(AuthResult).parse(
      visitorRegistration.body,
    );
    visitorAccessToken = visitor.data?.accessToken ?? "";

    const projectResponse = await request(app.getHttpServer())
      .post("/api/v1/projects")
      .set("Authorization", bearer(ownerAccessToken))
      .set("Idempotency-Key", randomUUID())
      .send({ name: "HTTP 验收项目" })
      .expect(201);
    const project = ApiResponseSchema(Project).parse(projectResponse.body);
    ownerProjectId = project.data?.id ?? "";

    const conversationResponse = await request(app.getHttpServer())
      .post(`/api/v1/projects/${ownerProjectId}/conversations`)
      .set("Authorization", bearer(ownerAccessToken))
      .send({ title: "仅所有者可见" })
      .expect(201);
    const conversation = ApiResponseSchema(Conversation).parse(
      conversationResponse.body,
    );
    ownerConversationId = conversation.data?.id ?? "";

    const hiddenProject = await request(app.getHttpServer())
      .get(`/api/v1/projects/${ownerProjectId}`)
      .set("Authorization", bearer(visitorAccessToken))
      .expect(404);
    expect(ErrorEnvelope.parse(hiddenProject.body).code).toBe(
      ERROR_CODES.PROJECT_NOT_FOUND,
    );

    const hiddenConversation = await request(app.getHttpServer())
      .get(`/api/v1/conversations/${ownerConversationId}`)
      .set("Authorization", bearer(visitorAccessToken))
      .expect(404);
    expect(ErrorEnvelope.parse(hiddenConversation.body).code).toBe(
      ERROR_CODES.CONVERSATION_NOT_FOUND,
    );
  });

  it.each([
    {
      name: "sending a message",
      policy: MESSAGE_RATE_LIMIT,
      suffix: "/messages",
      body: { content: "限流验收" },
      allowedStatus: 503,
      allowedCode: ERROR_CODES.SERVICE_UNAVAILABLE,
    },
    {
      name: "answering a card",
      policy: ANSWER_RATE_LIMIT,
      suffix: `/messages/${randomUUID()}/answer`,
      body: { values: ["限流验收"] },
      allowedStatus: 404,
      allowedCode: ERROR_CODES.CARD_NOT_FOUND,
    },
  ])("limits $name through the formal HTTP guard", async ({
    policy, suffix, body, allowedStatus, allowedCode,
  }) => {
    const database = app.get(DatabaseService).dataSource;
    const owner = await database.getRepository(UserEntity).findOneByOrFail({ email: ownerEmail });
    const limiter = app.get(RateLimitService);
    const admitted = await Promise.all(Array.from(
      { length: Math.min(policy.projectLimit, policy.userLimit) - 1 },
      () => limiter.consume({
        userUuid: owner.uuid,
        projectUuid: ownerProjectId,
        scopeUuid: ownerConversationId,
        ipAddress: `http-test-${runMarker}`,
        idempotencyKey: randomUUID(),
      }, policy),
    ));
    expect(admitted.every(({ allowed }) => allowed)).toBe(true);

    const submit = () => request(app.getHttpServer())
      .post(`/api/v1/conversations/${ownerConversationId}${suffix}`)
      .set("Authorization", bearer(ownerAccessToken))
      .set("Origin", webOrigin)
      .set("Idempotency-Key", randomUUID())
      .send(body);
    const allowed = await submit().expect(allowedStatus);
    expect(ErrorEnvelope.parse(allowed.body).code).toBe(allowedCode);

    const traceId = `rate-limit-${runMarker}`;
    const denied = await submit().set("X-Request-Id", traceId).expect(429);
    expect(ErrorEnvelope.parse(denied.body)).toMatchObject({
      code: ERROR_CODES.RATE_LIMITED,
      data: null,
      traceId,
    });
    expect(denied.headers["x-trace-id"]).toBe(traceId);
    expect(denied.headers["retry-after"]).toMatch(/^[1-9]\d*$/);
    expect(denied.headers["access-control-expose-headers"]).toContain("Retry-After");
  });

  it("returns a response envelope with 409 for a stale draft baseVersion", async () => {
    const body = {
      graph: {
        nodes: [{ id: "client", type: "client", label: "客户端" }],
        edges: [],
      },
      baseVersion: 0,
    };
    const firstSave = await request(app.getHttpServer())
      .put(`/api/v1/conversations/${ownerConversationId}/draft`)
      .set("Authorization", bearer(ownerAccessToken))
      .send(body)
      .expect(200);
    expect(
      ApiResponseSchema(SaveDraftResult).parse(firstSave.body).data,
    ).toMatchObject({ draftVersion: 1 });

    const staleSave = await request(app.getHttpServer())
      .put(`/api/v1/conversations/${ownerConversationId}/draft`)
      .set("Authorization", bearer(ownerAccessToken))
      .send(body)
      .expect(409);
    const conflict = ErrorEnvelope.parse(staleSave.body);
    expect(conflict).toMatchObject({
      code: ERROR_CODES.DRAFT_VERSION_CONFLICT,
      data: null,
    });
    expect(staleSave.headers["x-trace-id"]).toBe(conflict.traceId);
  });

  it("does not let an allowed multipart MIME bypass the filename allowlist", async () => {
    const response = await request(app.getHttpServer())
      .post(`/api/v1/projects/${ownerProjectId}/files`)
      .set("Authorization", bearer(ownerAccessToken))
      .attach("file", Buffer.from("plain text"), {
        filename: "architecture.exe",
        contentType: "text/plain",
      })
      .expect(415);
    expect(ErrorEnvelope.parse(response.body)).toMatchObject({
      code: ERROR_CODES.FILE_TYPE_UNSUPPORTED,
      data: null,
    });
  });

  it("rejects a multipart file one byte above the shared upload limit", async () => {
    const response = await request(app.getHttpServer())
      .post(`/api/v1/projects/${ownerProjectId}/files`)
      .set("Authorization", bearer(ownerAccessToken))
      .attach("file", Buffer.alloc(FILE_UPLOAD_MAX_BYTES + 1), {
        filename: "oversize.png",
        contentType: "image/png",
      })
      .expect(413);
    expect(ErrorEnvelope.parse(response.body)).toMatchObject({
      code: ERROR_CODES.FILE_TOO_LARGE,
      data: null,
    });
  }, 20_000);

  it("streams a persisted terminal run as ordered SSE snapshot frames", async () => {
    const database = app.get(DatabaseService).dataSource;
    const conversation = await database
      .getRepository(ConversationEntity)
      .findOneByOrFail({ uuid: ownerConversationId });
    const messages = await database.getRepository(MessageEntity).save([
      {
        conversationId: conversation.id,
        role: "user",
        content: "验收 SSE",
      },
      {
        conversationId: conversation.id,
        role: "assistant",
        content: "持久化回答",
      },
    ]);
    const userMessage = messages[0];
    const assistantMessage = messages[1];
    if (!userMessage || !assistantMessage) {
      throw new Error("SSE 验收消息写入不完整");
    }
    const run = await database.getRepository(RunEntity).save({
      conversationId: conversation.id,
      userMessageId: userMessage.id,
      assistantMessageId: assistantMessage.id,
      status: "succeeded",
      finishReason: "stop",
      metadata: {},
      finishedAt: new Date(),
    });
    const requestTraceId = `sse-http-${runMarker}`;

    const response = await request(app.getHttpServer())
      .get(`/api/v1/runs/${run.uuid}/stream`)
      .set("Authorization", bearer(ownerAccessToken))
      .set("X-Request-Id", requestTraceId)
      .expect(200)
      .expect("Content-Type", /text\/event-stream/);
    expect(response.headers["cache-control"]).toBe("no-cache, no-transform");
    expect(response.headers["x-accel-buffering"]).toBe("no");
    expect(response.headers["x-trace-id"]).toBe(requestTraceId);

    const frames = response.text
      .split(/\r?\n/)
      .filter((line) => line.startsWith("data: "))
      .map((line) => parseSseData(line.slice("data: ".length)));
    expect(frames.map((frame) => frame?.type ?? null)).toEqual([
      "run-start",
      "text-delta",
      "done",
      null,
    ]);
    expect(frames[0]).toMatchObject({
      type: "run-start",
      runId: run.uuid,
      traceId: requestTraceId,
    });
    expect(frames[1]).toMatchObject({
      type: "text-delta",
      content: "持久化回答",
      replace: true,
    });
  });
});
