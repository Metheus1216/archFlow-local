import { createHash } from "node:crypto";
import { Inject, Injectable } from "@nestjs/common";
import { z } from "zod";
import { RedisService } from "../../infra/redis.service.js";

const RATE_LIMIT_SCRIPT = `
local window = tonumber(ARGV[1])

if redis.call('EXISTS', KEYS[4]) == 1 then
  return { 1, 0, 0 }
end

local limits = { tonumber(ARGV[2]), tonumber(ARGV[3]), tonumber(ARGV[4]) }
local retryAfter = 0

for index = 1, 3 do
  local count = tonumber(redis.call('GET', KEYS[index]) or '0')
  if count >= limits[index] then
    local ttl = redis.call('PTTL', KEYS[index])
    if ttl == -1 then
      redis.call('PEXPIRE', KEYS[index], window)
      ttl = window
    end
    retryAfter = math.max(retryAfter, ttl, 1)
  end
end

if retryAfter > 0 then
  return { 0, 0, retryAfter }
end

local remaining = nil
for index = 1, 3 do
  local count = redis.call('INCR', KEYS[index])
  local ttl = redis.call('PTTL', KEYS[index])
  if count == 1 or ttl == -1 then
    redis.call('PEXPIRE', KEYS[index], window)
  end
  local available = limits[index] - count
  if remaining == nil or available < remaining then
    remaining = available
  end
end

redis.call('SET', KEYS[4], '1', 'PX', window)
return { 1, remaining, 0 }
`;

const RedisDecision = z.tuple([
  z.coerce.number().int().min(0).max(1),
  z.coerce.number().int().min(0),
  z.coerce.number().int().min(0),
]);

export type RateLimitIdentity = {
  userUuid: string;
  projectUuid: string;
  scopeUuid: string;
  idempotencyKey: string;
  ipAddress: string;
};

export type RateLimitPolicy = {
  action: string;
  userLimit: number;
  projectLimit: number;
  ipLimit: number;
  windowMs: number;
};

export type RateLimitDecision = {
  allowed: boolean;
  remaining: number;
  retryAfterSeconds: number;
};

@Injectable()
export class RateLimitService {
  constructor(
    @Inject(RedisService) private readonly redis: Pick<RedisService, "client">,
  ) {}

  consume = async (
    {
      userUuid,
      projectUuid,
      scopeUuid,
      idempotencyKey,
      ipAddress,
    }: RateLimitIdentity,
    policy: RateLimitPolicy,
  ): Promise<RateLimitDecision> => {
    if (this.redis.client.status !== "ready") {
      throw new Error("Redis rate-limit client is unavailable");
    }

    const ipTag = createHash("sha256").update(ipAddress).digest("hex");
    const prefix = `archflow:rate:v2:{${policy.action}}`;
    const keys = [
      `${prefix}:user:${userUuid}`,
      `${prefix}:project:${projectUuid}`,
      `${prefix}:ip:${ipTag}`,
      `${prefix}:receipt:${userUuid}:${scopeUuid}:${idempotencyKey}`,
    ];
    const raw = await this.redis.client.eval(
      RATE_LIMIT_SCRIPT,
      keys.length,
      ...keys,
      String(policy.windowMs),
      String(policy.userLimit),
      String(policy.projectLimit),
      String(policy.ipLimit),
    );
    const [allowed, remaining, retryAfterMs] = RedisDecision.parse(raw);

    return {
      allowed: allowed === 1,
      remaining,
      retryAfterSeconds:
        retryAfterMs > 0 ? Math.max(1, Math.ceil(retryAfterMs / 1_000)) : 0,
    };
  };
}
