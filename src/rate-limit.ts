import { createHmac } from "node:crypto";
import { Ratelimit } from "@upstash/ratelimit";
import { Redis } from "@upstash/redis";
import type { CreateLimiter, LimitDecision } from "./contracts.ts";

/** Per check. A cold process needs most of a second for its first connection. */
const TIMEOUT_MS = 1500;
const BURST_LIMIT = 5;
const SUSTAINED_LIMIT = 40;

export interface UpstashLimiterOptions {
  url: string | undefined;
  token: string | undefined;
  /** Secret for hashing client addresses, so Redis never stores a raw IP. */
  ipKey: string | undefined;
  namespace: string;
}

/**
 * Setup happens on the first check so that a missing or broken configuration
 * only disables link creation, never redirects.
 */
export function createUpstashLimiter(options: UpstashLimiterOptions): CreateLimiter {
  let check: CreateLimiter["check"] | undefined;

  return {
    async check(clientIp) {
      check ??= connect(options);
      return check(clientIp);
    },
  };
}

function connect({ url, token, ipKey, namespace }: UpstashLimiterOptions): CreateLimiter["check"] {
  if (!url || !token || !ipKey) throw new Error("Rate limiter is not configured");

  const shared = {
    timeout: TIMEOUT_MS,
    analytics: false,
    ephemeralCache: false,
    enableTelemetry: false,
  } as const;
  const prefix = `kisa:${namespace}:create:ip`;

  const burst = new Ratelimit({
    ...shared,
    // Replies with [remaining, reset, limit]; remaining is -1 when denied.
    redis: createCheckedRedis(
      url,
      token,
      ([remaining, reset, limit]) =>
        remaining >= -1 && remaining < BURST_LIMIT && reset > 0 && limit === BURST_LIMIT,
      3,
    ),
    prefix: `${prefix}:burst`,
    limiter: Ratelimit.tokenBucket(1, "2 s", BURST_LIMIT),
  });
  const sustained = new Ratelimit({
    ...shared,
    // Replies with [used, limit]; used includes this request.
    redis: createCheckedRedis(
      url,
      token,
      ([used, limit]) => used >= 1 && limit === SUSTAINED_LIMIT,
      2,
    ),
    prefix: `${prefix}:sustained`,
    limiter: Ratelimit.fixedWindow(SUSTAINED_LIMIT, "10 m"),
  });

  return async (clientIp) => {
    const identifier = createHmac("sha256", ipKey).update(clientIp).digest("hex");

    // Sequential so that a denied burst does not use up the sustained budget.
    const burstDecision = await consume(burst, identifier);
    return burstDecision.allowed ? consume(sustained, identifier) : burstDecision;
  };
}

/**
 * Checks script replies before the SDK does arithmetic on them: it would treat
 * a null counter as 0 and allow the request.
 */
function createCheckedRedis(
  url: string,
  token: string,
  isPlausible: (reply: number[]) => boolean,
  replyLength: number,
): Redis {
  const redis = new Redis({
    url,
    token,
    retry: false,
    enableTelemetry: false,
    enableAutoPipelining: false,
    // Integers already arrive as JSON numbers. Parsing would also turn numeric
    // strings into numbers and hide a malformed reply from the check below.
    automaticDeserialization: false,
  });
  const { eval: runScript, evalsha: runCachedScript } = redis;

  const checked = <T>(reply: T): T => {
    if (
      !Array.isArray(reply) ||
      reply.length !== replyLength ||
      !reply.every((value) => Number.isSafeInteger(value)) ||
      !isPlausible(reply)
    ) {
      throw new Error("Rate limiter returned a malformed response");
    }
    return reply;
  };
  redis.eval = async (...args) => checked(await runScript(...args));
  redis.evalsha = async (...args) => checked(await runCachedScript(...args));
  return redis;
}

async function consume(limiter: Ratelimit, identifier: string): Promise<LimitDecision> {
  const { success, reason, reset } = await limiter.limit(identifier);

  // The SDK reports a timeout as success, which would fail open.
  if (reason === "timeout") throw new Error("Rate limiter timed out");
  if (success) return { allowed: true };

  const retryAfterSeconds = Math.max(1, Math.ceil((reset - Date.now()) / 1000));
  return { allowed: false, retryAfterSeconds };
}
