import "reflect-metadata";
import { randomUUID } from "node:crypto";
import { ERROR_CODES } from "@arch-flow/shared";
import {
  HttpException,
  Logger,
  type ArgumentsHost,
  type ExecutionContext,
} from "@nestjs/common";
import { Reflector } from "@nestjs/core";
import type { Response } from "express";
import { describe, expect, it, vi } from "vitest";
import { HttpExceptionFilter } from "../src/common/http-exception.filter.js";
import { apiError } from "../src/common/api-response.js";
import {
  AuthenticatedRateLimit,
  AuthenticatedRateLimitGuard,
} from "../src/common/rate-limit/authenticated-rate-limit.guard.js";
import type { AuthenticatedRequest } from "../src/modules/auth/auth.guard.js";

const policy = {
  action: "message",
  userLimit: 2,
  projectLimit: 1,
  ipLimit: 4,
  windowMs: 60_000,
};

const rateLimitedHandler = () => undefined;
AuthenticatedRateLimit(policy)(
  undefined,
  rateLimitedHandler,
  Object.getOwnPropertyDescriptor(
    { rateLimitedHandler },
    "rateLimitedHandler",
  ) ?? {},
);

const contextFor = (request: AuthenticatedRequest): ExecutionContext =>
  ({
    getHandler: () => rateLimitedHandler,
    switchToHttp: () => ({ getRequest: <T>() => request as T }),
  }) as ExecutionContext;

const requestFor = (
  response: Pick<Response, "setHeader">,
): AuthenticatedRequest =>
  ({
    auth: { userId: "42", userUuid: randomUUID(), sessionId: randomUUID() },
    headers: { "idempotency-key": randomUUID() },
    params: { conversationId: randomUUID() },
    ip: "203.0.113.42",
    socket: { remoteAddress: "203.0.113.42" },
    res: response,
  }) as unknown as AuthenticatedRequest;

const exceptionBody = (error: unknown): { code?: string } => {
  expect(error).toBeInstanceOf(HttpException);
  const response = (error as HttpException).getResponse();
  return typeof response === "object" ? response : {};
};

describe("authenticated costly-operation rate-limit guard", () => {
  it("returns RATE_LIMITED and Retry-After when either atomic quota is exhausted", async () => {
    const response = { setHeader: vi.fn<Response["setHeader"]>() };
    const request = requestFor(response);
    const guard = new AuthenticatedRateLimitGuard(
      {
        dataSource: {
          query: async () => [
            { project_uuid: randomUUID(), idempotency_replay: false },
          ],
        },
      },
      {
        consume: async () => ({
          allowed: false,
          remaining: 0,
          retryAfterSeconds: 37,
        }),
      },
      new Reflector(),
    );

    try {
      await guard.canActivate(contextFor(request));
      expect.unreachable("rate-limited request should throw");
    } catch (error) {
      expect((error as HttpException).getStatus()).toBe(429);
      expect(exceptionBody(error).code).toBe(ERROR_CODES.RATE_LIMITED);
      expect(response.setHeader).toHaveBeenCalledWith("Retry-After", "37");
    }
  });

  it("fails closed with SERVICE_UNAVAILABLE when Redis cannot decide", async () => {
    const log = vi
      .spyOn(Logger.prototype, "error")
      .mockImplementation(() => undefined);
    const request = requestFor({ setHeader: () => undefined });
    const guard = new AuthenticatedRateLimitGuard(
      {
        dataSource: {
          query: async () => [
            { project_uuid: randomUUID(), idempotency_replay: false },
          ],
        },
      },
      {
        consume: async () => {
          throw new Error("redis offline");
        },
      },
      new Reflector(),
    );

    try {
      await guard.canActivate(contextFor(request));
      expect.unreachable("Redis failure should throw");
    } catch (error) {
      expect((error as HttpException).getStatus()).toBe(503);
      expect(exceptionBody(error).code).toBe(ERROR_CODES.SERVICE_UNAVAILABLE);
    } finally {
      log.mockRestore();
    }
  });

  it("defers an unknown or foreign conversation to the existing ownership path", async () => {
    const request = requestFor({ setHeader: () => undefined });
    const guard = new AuthenticatedRateLimitGuard(
      { dataSource: { query: async () => [] } },
      {
        consume: async () => {
          throw new Error("must not consume quota");
        },
      },
      new Reflector(),
    );

    await expect(guard.canActivate(contextFor(request))).resolves.toBe(true);
  });

  it("defers malformed conversation IDs to the route validation pipe without querying PostgreSQL", async () => {
    const request = requestFor({ setHeader: () => undefined });
    request.params.conversationId = "invalid";
    const query = vi.fn(async () => []);
    const guard = new AuthenticatedRateLimitGuard(
      { dataSource: { query } },
      {
        consume: async () => {
          throw new Error("must not consume quota");
        },
      },
      new Reflector(),
    );

    await expect(guard.canActivate(contextFor(request))).resolves.toBe(true);
    expect(query).not.toHaveBeenCalled();
  });

  it("defers a missing idempotency key to the route validation pipe without querying PostgreSQL", async () => {
    const request = requestFor({ setHeader: () => undefined });
    delete request.headers["idempotency-key"];
    const query = vi.fn(async () => []);
    const guard = new AuthenticatedRateLimitGuard(
      { dataSource: { query } },
      {
        consume: async () => {
          throw new Error("must not consume quota");
        },
      },
      new Reflector(),
    );

    await expect(guard.canActivate(contextFor(request))).resolves.toBe(true);
    expect(query).not.toHaveBeenCalled();
  });

  it("lets a persisted idempotent replay bypass quota consumption", async () => {
    const request = requestFor({ setHeader: () => undefined });
    const guard = new AuthenticatedRateLimitGuard(
      {
        dataSource: {
          query: async () => [
            { project_uuid: randomUUID(), idempotency_replay: true },
          ],
        },
      },
      {
        consume: async () => {
          throw new Error("persisted replay must not consume quota");
        },
      },
      new Reflector(),
    );

    await expect(guard.canActivate(contextFor(request))).resolves.toBe(true);
  });

  it("passes the direct request IP to the Redis quota decision", async () => {
    const request = requestFor({ setHeader: () => undefined });
    let consumedIpAddress: string | undefined;
    const guard = new AuthenticatedRateLimitGuard(
      {
        dataSource: {
          query: async () => [
            { project_uuid: randomUUID(), idempotency_replay: false },
          ],
        },
      },
      {
        consume: async (identity) => {
          consumedIpAddress = identity.ipAddress;
          return { allowed: true, remaining: 1, retryAfterSeconds: 0 };
        },
      },
      new Reflector(),
    );

    await expect(guard.canActivate(contextFor(request))).resolves.toBe(true);
    expect(consumedIpAddress).toBe("203.0.113.42");
  });

  it("looks up only active conversations and projects for quota ownership", async () => {
    const request = requestFor({ setHeader: () => undefined });
    let ownershipQuery = "";
    const guard = new AuthenticatedRateLimitGuard(
      {
        dataSource: {
          query: async (query: string) => {
            ownershipQuery = query;
            return [];
          },
        },
      },
      {
        consume: async () => {
          throw new Error("must not consume quota");
        },
      },
      new Reflector(),
    );

    await expect(guard.canActivate(contextFor(request))).resolves.toBe(true);
    expect(ownershipQuery).toContain("conversation.deleted_at IS NULL");
    expect(ownershipQuery).toContain("project.deleted_at IS NULL");
  });

  it("normalizes UUID casing before ownership lookup and Redis keying", async () => {
    const request = requestFor({ setHeader: () => undefined });
    request.auth.userUuid = request.auth.userUuid.toUpperCase();
    request.params.conversationId = request.params.conversationId.toUpperCase();
    let queryParameters: unknown[] = [];
    let consumedIdentity: { userUuid: string; scopeUuid: string } | undefined;
    const guard = new AuthenticatedRateLimitGuard(
      {
        dataSource: {
          query: async (_query: string, parameters?: unknown[]) => {
            queryParameters = parameters ?? [];
            return [{ project_uuid: randomUUID(), idempotency_replay: false }];
          },
        },
      },
      {
        consume: async (identity) => {
          consumedIdentity = identity;
          return { allowed: true, remaining: 1, retryAfterSeconds: 0 };
        },
      },
      new Reflector(),
    );

    await expect(guard.canActivate(contextFor(request))).resolves.toBe(true);
    expect(queryParameters[0]).toBe(
      request.params.conversationId.toLowerCase(),
    );
    expect(queryParameters[1]).toBe(request.auth.userUuid.toLowerCase());
    expect(consumedIdentity).toMatchObject({
      userUuid: request.auth.userUuid.toLowerCase(),
      scopeUuid: request.params.conversationId.toLowerCase(),
    });
  });

  it("does not permit quota bypass when authentication context is absent", async () => {
    const request = requestFor({ setHeader: () => undefined });
    delete (request as Partial<AuthenticatedRequest>).auth;
    const guard = new AuthenticatedRateLimitGuard(
      {
        dataSource: {
          query: async () => {
            throw new Error("must not query");
          },
        },
      },
      {
        consume: async () => {
          throw new Error("must not consume quota");
        },
      },
      new Reflector(),
    );

    try {
      await guard.canActivate(contextFor(request));
      expect.unreachable("missing authentication should throw");
    } catch (error) {
      expect((error as HttpException).getStatus()).toBe(401);
      expect(exceptionBody(error).code).toBe(ERROR_CODES.TOKEN_INVALID);
    }
  });

  it("serializes a rate-limit exception through the standard API error envelope", () => {
    const responseState: {
      headers: Record<string, string>;
      body?: unknown;
      status?: number;
    } = {
      headers: { "Retry-After": "37" },
    };
    const adapter = {
      isHeadersSent: () => false,
      setHeader: (_response: unknown, name: string, value: string) => {
        responseState.headers[name] = value;
      },
      reply: (_response: unknown, body: unknown, status: number) => {
        responseState.body = body;
        responseState.status = status;
      },
    };
    const host = {
      switchToHttp: () => ({
        getRequest: () => ({ headers: {} }),
        getResponse: () => responseState,
      }),
    } as ArgumentsHost;
    const filter = new HttpExceptionFilter({ httpAdapter: adapter } as never);

    filter.catch(apiError(429, ERROR_CODES.RATE_LIMITED, "请求过于频繁"), host);

    expect(responseState.status).toBe(429);
    expect(responseState.headers["Retry-After"]).toBe("37");
    expect(responseState.body).toMatchObject({
      code: ERROR_CODES.RATE_LIMITED,
      message: "请求过于频繁",
      data: null,
    });
    expect(responseState.body).toHaveProperty("traceId");
  });
});
