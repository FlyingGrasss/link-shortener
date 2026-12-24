import type { Express } from "express";
import { createClientIpResolver } from "./client-ip.ts";
import { resolveConfig } from "./config.ts";
import { createApp } from "./create-app.ts";
import { createRepository } from "./db.ts";
import { createUpstashLimiter } from "./rate-limit.ts";

export interface Runtime {
  app: Express;
  port: number;
  host: string;
  close(): Promise<void>;
}

/** Wires the real dependencies together. Call once per process. */
export function createRuntime(env: NodeJS.ProcessEnv = process.env): Runtime {
  const config = resolveConfig(env);
  if (!config.databaseUrl) throw new Error("DATABASE_URL is required. See .env.example.");

  const { repository, close } = createRepository(config.databaseUrl);
  const app = createApp({
    repository,
    limiter: createUpstashLimiter({
      url: config.upstashUrl,
      token: config.upstashToken,
      ipKey: config.rateLimitIpKey,
      namespace: config.namespace,
    }),
    resolveClientIp: createClientIpResolver({ isVercel: config.isVercel }),
    adminToken: config.adminToken,
    baseUrl: config.baseUrl,
    ownHosts: config.ownHosts,
    indexable: config.indexable,
  });

  return { app, port: config.port, host: config.host, close };
}
