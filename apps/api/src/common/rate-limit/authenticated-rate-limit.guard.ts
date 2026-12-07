import {
  Inject,
  Injectable,
  Logger,
  SetMetadata,
  type CanActivate,
  type ExecutionContext,
} from "@nestjs/common";
import { Reflector } from "@nestjs/core";
import { ERROR_CODES, IdempotencyKey } from "@arch-flow/shared";
import { z } from "zod";
import { apiError } from "../api-response.js";
import { DatabaseService } from "../../database/database.service.js";
import type { AuthenticatedRequest } from "../../modules/auth/auth.guard.js";
import {
  RateLimitService,
  type RateLimitPolicy,
} from "./rate-limit.service.js";

export const RATE_LIMIT_METADATA = Symbol("RATE_LIMIT_METADATA");
const ResourceUuid = z.uuid();

export const AuthenticatedRateLimit = (
  policy: RateLimitPolicy,
): MethodDecorator => SetMetadata(RATE_LIMIT_METADATA, policy);

export const MESSAGE_RATE_LIMIT: RateLimitPolicy = {
  action: "message",
  userLimit: 8,
  projectLimit: 6,
  ipLimit: 40,
  windowMs: 60_000,
};

export const ANSWER_RATE_LIMIT: RateLimitPolicy = {
  action: "answer",
  userLimit: 12,
  projectLimit: 10,
  ipLimit: 60,
  windowMs: 60_000,
};

type ProjectRow = { project_uuid: string; idempotency_replay: boolean };

@Injectable()
export class AuthenticatedRateLimitGuard implements CanActivate {
  private readonly logger = new Logger(AuthenticatedRateLimitGuard.name);

  constructor(
    @Inject(DatabaseService)
    private readonly database: Pick<DatabaseService, "dataSource">,
    private readonly limiter: RateLimitService,
    private readonly reflector: Reflector,
  ) {}

  canActivate = async (context: ExecutionContext): Promise<boolean> => {
    const policy = this.reflector.get<RateLimitPolicy | undefined>(
      RATE_LIMIT_METADATA,
      context.getHandler(),
    );
    if (!policy) return true;

    const request = context.switchToHttp().getRequest<AuthenticatedRequest>();
    const userUuid = ResourceUuid.safeParse(request.auth?.userUuid);
    if (!userUuid.success) {
      throw apiError(
        401,
        ERROR_CODES.TOKEN_INVALID,
        "登录身份无效，请重新登录",
      );
    }
    const conversationId = ResourceUuid.safeParse(
      request.params?.conversationId,
    );
    const idempotencyKey = IdempotencyKey.safeParse(
      request.headers["idempotency-key"],
    );
    if (!conversationId.success || !idempotencyKey.success) return true;
    const normalizedUserUuid = userUuid.data.toLowerCase();
    const normalizedConversationId = conversationId.data.toLowerCase();

    let rows: ProjectRow[];
    try {
      rows = await this.database.dataSource.query<ProjectRow[]>(
        `SELECT project.uuid AS project_uuid,
                EXISTS (
                  SELECT 1 FROM runs AS run
                  WHERE run.conversation_id = conversation.id
                    AND (run.metadata -> 'receipts') @> CAST($3 AS jsonb)
                ) AS idempotency_replay
         FROM conversations AS conversation
         INNER JOIN projects AS project ON project.id = conversation.project_id
         INNER JOIN users AS owner ON owner.id = project.user_id
         WHERE conversation.uuid = $1
           AND conversation.deleted_at IS NULL
           AND project.deleted_at IS NULL
           AND owner.uuid = $2
         LIMIT 1`,
        [
          normalizedConversationId,
          normalizedUserUuid,
          JSON.stringify([{ key: idempotencyKey.data }]),
        ],
      );
    } catch {
      this.logger.error("限流归属查询失败");
      throw apiError(
        503,
        ERROR_CODES.SERVICE_UNAVAILABLE,
        "限流服务暂不可用，请稍后重试",
      );
    }

    const row = rows[0];
    if (!row || row.idempotency_replay) return true;

    const ipAddress = request.socket?.remoteAddress;
    if (!ipAddress) {
      this.logger.error("限流来源地址不可用");
      throw apiError(
        503,
        ERROR_CODES.SERVICE_UNAVAILABLE,
        "限流服务暂不可用，请稍后重试",
      );
    }

    let decision;
    try {
      decision = await this.limiter.consume(
        {
          userUuid: normalizedUserUuid,
          projectUuid: row.project_uuid,
          scopeUuid: normalizedConversationId,
          idempotencyKey: idempotencyKey.data,
          ipAddress,
        },
        policy,
      );
    } catch {
      this.logger.error("Redis 限流决策失败");
      throw apiError(
        503,
        ERROR_CODES.SERVICE_UNAVAILABLE,
        "限流服务暂不可用，请稍后重试",
      );
    }

    if (!decision.allowed) {
      const retryAfter = String(Math.max(1, decision.retryAfterSeconds));
      request.res?.setHeader("Retry-After", retryAfter);
      throw apiError(429, ERROR_CODES.RATE_LIMITED, "请求过于频繁，请稍后重试");
    }

    return true;
  };
}
