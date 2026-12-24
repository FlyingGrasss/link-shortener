export const DEFAULT_PORT = 4200;
export const DEFAULT_ADMIN_TOKEN = "dev-token";
export const MIN_ADMIN_TOKEN_LENGTH = 24;
const DEFAULT_HOST = "127.0.0.1";
/** Values that were published in this repository, so they are not secrets. */
const PUBLIC_ADMIN_TOKENS = new Set([DEFAULT_ADMIN_TOKEN, "replace-with-a-long-random-token"]);

export interface Config {
  port: number;
  /** Address the local server binds to; unused on Vercel. */
  host: string;
  /** Canonical origin without a trailing slash. */
  baseUrl: string;
  adminToken: string;
  /** Empty only in local development, when DATABASE_URL is not set. */
  databaseUrl: string;
  upstashUrl: string | undefined;
  upstashToken: string | undefined;
  rateLimitIpKey: string | undefined;
  ownHosts: string[];
  indexable: boolean;
  isVercel: boolean;
  namespace: string;
}

/** Error messages name the variable but never echo its value. */
export function resolveConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const port = parsePort(env.PORT);
  const isVercel = read(env.VERCEL) !== undefined;
  const strict = isVercel || env.NODE_ENV === "production";
  const vercelEnv = read(env.VERCEL_ENV);
  const vercelUrl = read(env.VERCEL_URL);

  return {
    port,
    host: read(env.HOST) ?? DEFAULT_HOST,
    baseUrl: resolveBaseUrl({
      configured: read(env.BASE_URL),
      previewHost: isVercel && vercelEnv === "preview" ? vercelUrl : undefined,
      strict,
      port,
    }),
    adminToken: resolveAdminToken(read(env.ADMIN_TOKEN), strict),
    databaseUrl: resolveDatabaseUrl(read(env.DATABASE_URL), strict),
    upstashUrl: read(env.UPSTASH_REDIS_REST_URL),
    upstashToken: read(env.UPSTASH_REDIS_REST_TOKEN),
    rateLimitIpKey: read(env.RATE_LIMIT_IP_KEY),
    ownHosts: [
      vercelUrl,
      read(env.VERCEL_PROJECT_PRODUCTION_URL),
      read(env.VERCEL_BRANCH_URL),
      ...parseOwnHosts(read(env.OWN_HOSTS)),
    ].filter((host): host is string => host !== undefined),
    indexable: vercelEnv === "production",
    isVercel,
    namespace: vercelEnv ?? "local",
  };
}

function read(raw: string | undefined): string | undefined {
  return raw?.trim() || undefined;
}

function parseOwnHosts(raw: string | undefined): string[] {
  const hosts = (raw ?? "").split(",").map((host) => host.trim()).filter(Boolean);
  for (const host of hosts) {
    // A pasted URL would otherwise parse as the host "https" and protect nothing.
    if (/[\s/\\?#@]/.test(host) || !URL.canParse(`http://${host}`)) {
      throw new Error("OWN_HOSTS yalnızca virgülle ayrılmış alan adları içerebilir.");
    }
  }
  return hosts;
}

function parsePort(raw: string | undefined): number {
  if (raw === undefined || raw.trim() === "") return DEFAULT_PORT;

  const port = Number(raw);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error("PORT 1 ile 65535 arasında bir tam sayı olmalı.");
  }
  return port;
}

function resolveBaseUrl(options: {
  configured: string | undefined;
  previewHost: string | undefined;
  strict: boolean;
  port: number;
}): string {
  if (options.configured) return normalizeBaseUrl(options.configured);
  if (options.previewHost) return normalizeBaseUrl(`https://${options.previewHost}`);
  if (options.strict) throw new Error("BASE_URL üretimde zorunlu.");
  return `http://localhost:${options.port}`;
}

function normalizeBaseUrl(value: string): string {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error("BASE_URL geçerli bir adres değil.");
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error("BASE_URL yalnızca http:// veya https:// ile başlayabilir.");
  }
  if (parsed.username || parsed.password) {
    throw new Error("BASE_URL kullanıcı adı veya parola içeremez.");
  }
  if (parsed.search || parsed.hash) {
    throw new Error("BASE_URL sorgu dizesi veya çapa içeremez.");
  }
  if (parsed.pathname !== "/") {
    throw new Error("BASE_URL yol içeremez; yalnızca alan adını yazın.");
  }

  return parsed.origin;
}

function resolveAdminToken(token: string | undefined, strict: boolean): string {
  if (!strict) return token ?? DEFAULT_ADMIN_TOKEN;

  if (!token || PUBLIC_ADMIN_TOKENS.has(token) || token.length < MIN_ADMIN_TOKEN_LENGTH) {
    throw new Error(
      `ADMIN_TOKEN üretimde zorunlu; en az ${MIN_ADMIN_TOKEN_LENGTH} karakterlik gizli bir değer olmalı.`,
    );
  }
  return token;
}

function resolveDatabaseUrl(url: string | undefined, strict: boolean): string {
  if (!url && strict) throw new Error("DATABASE_URL üretimde zorunlu.");
  return url ?? "";
}
