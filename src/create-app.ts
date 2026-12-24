import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import express from "express";
import type { NextFunction, Request, Response } from "express";
import type { CreateAppOptions, LimitDecision, LinkCursor, LinkRecord } from "./contracts.ts";
import { generateSlug, isReservedSlug, SLUG_PATTERN } from "./slug.ts";
import { lastUtcDays } from "./time.ts";
import { buildOwnHosts, isSafeRedirectUrl, validateTargetUrl } from "./url.ts";
import {
  landingPage,
  notFoundPage,
  SCRIPT_HASH,
  serverErrorPage,
  serviceUnavailablePage,
  statsPage,
  STYLE_HASH,
} from "./views.ts";

const MAX_SLUG_ATTEMPTS = 10;
const MAX_BODY_BYTES = 16 * 1024;
const DEFAULT_PAGE_SIZE = 50;
const MAX_PAGE_SIZE = 100;
const STATS_DAYS = 14;
const UNAVAILABLE_RETRY_SECONDS = 5;
const DELETE_KEY_BYTES = 32;
/** 32 bytes as unpadded base64url. */
const DELETE_KEY_PATTERN = /^[A-Za-z0-9_-]{43}$/;

const CONTENT_SECURITY_POLICY = [
  "default-src 'self'",
  "img-src 'self' data:",
  `style-src '${STYLE_HASH}'`,
  `script-src '${SCRIPT_HASH}'`,
  "base-uri 'none'",
  "frame-ancestors 'none'",
  "form-action 'self'",
].join("; ");

class DatabaseUnavailableError extends Error {
  override name = "DatabaseUnavailableError";
}

export function createApp(options: CreateAppOptions): express.Express {
  const app = express();
  const { repository, limiter } = options;
  const indexable = options.indexable ?? false;
  const ownHosts = buildOwnHosts(options.baseUrl, options.ownHosts);
  const parseJson = express.json({ limit: MAX_BODY_BYTES });

  app.disable("x-powered-by");
  app.set("case sensitive routing", true);

  app.use((_req, res, next) => {
    res.locals.requestId = randomUUID();
    res.setHeader("X-Request-Id", res.locals.requestId);
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader("X-Frame-Options", "DENY");
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Content-Security-Policy", CONTENT_SECURITY_POLICY);
    // Default for every response; only the public landing page opts out.
    res.setHeader("X-Robots-Tag", "noindex, nofollow");
    next();
  });

  app.get("/", routeLabel("landing"), (_req, res) => {
    if (indexable) res.removeHeader("X-Robots-Tag");
    res.type("html").send(landingPage());
  });

  app.get("/favicon.ico", (_req, res) => {
    res.status(204).end();
  });

  app.get("/robots.txt", (_req, res) => {
    // Short links stay crawlable so that crawlers can see their noindex header.
    res.type("text/plain").send(`User-agent: *\nDisallow: ${indexable ? "/api/" : "/"}\n`);
  });

  app.get("/healthz", routeLabel("health"), async (_req, res) => {
    await fromDatabase(() => repository.ping());
    res.json({ status: "ok" });
  });

  const enforceRateLimit = async (
    req: Request,
    res: Response,
    next: NextFunction,
  ): Promise<void> => {
    const clientIp = options.resolveClientIp(req);
    if (clientIp === null) {
      logEvent(res, "client_ip_unavailable");
      res.status(503).json({
        error: "client_ip_unavailable",
        message: "İstek şu anda işlenemiyor. Lütfen biraz sonra tekrar deneyin.",
      });
      return;
    }

    let decision: LimitDecision;
    try {
      decision = await limiter.check(clientIp);
    } catch (error) {
      logEvent(res, "rate_limit_unavailable", error);
      res.setHeader("Retry-After", String(UNAVAILABLE_RETRY_SECONDS));
      res.status(503).json({
        error: "rate_limit_unavailable",
        message: "Şu anda yeni bağlantı oluşturulamıyor. Lütfen biraz sonra tekrar deneyin.",
      });
      return;
    }

    if (!decision.allowed) {
      res.setHeader("Retry-After", String(decision.retryAfterSeconds));
      res.status(429).json({
        error: "rate_limited",
        message: "Çok fazla bağlantı isteği. Lütfen biraz sonra tekrar deneyin.",
      });
      return;
    }

    next();
  };

  app.post(
    "/api/links",
    routeLabel("create"),
    requireJson,
    rejectDeclaredOversize,
    enforceRateLimit,
    parseJson,
    async (req, res) => {
      const body: unknown = req.body;
      if (!isRecord(body)) {
        res.status(400).json({
          error: "invalid_body",
          message: "İstek gövdesi bir JSON nesnesi olmalı.",
        });
        return;
      }

      const urlResult = validateTargetUrl(body.url, ownHosts);
      if (!urlResult.ok) {
        res.status(400).json({ error: "invalid_url", message: urlResult.message });
        return;
      }

      const { url } = urlResult;
      const slugValue = body.slug;
      const deleteKey = randomBytes(DELETE_KEY_BYTES).toString("base64url");
      const deleteKeyHash = hashDeleteKey(deleteKey);
      let slug: string | null;

      if (slugValue === undefined || slugValue === null) {
        slug = await insertWithGeneratedSlug(url, deleteKeyHash);
        if (slug === null) {
          logEvent(res, "slug_generation_failed");
          res.status(500).json({
            error: "slug_generation_failed",
            message: "Kısa bağlantı oluşturulamadı. Lütfen tekrar deneyin.",
          });
          return;
        }
      } else {
        if (typeof slugValue !== "string" || !SLUG_PATTERN.test(slugValue)) {
          res.status(400).json({
            error: "invalid_slug",
            message:
              "Kısa ad 3–32 karakter olmalı; yalnızca harf, rakam, tire ve alt çizgi içerebilir.",
          });
          return;
        }

        if (isReservedSlug(slugValue)) {
          res.status(400).json({
            error: "invalid_slug",
            message: "Bu kısa ad ayrılmış. Başka bir ad deneyin.",
          });
          return;
        }

        const inserted = await fromDatabase(() =>
          repository.insertLink({ slug: slugValue, url, deleteKeyHash }),
        );
        if (!inserted) {
          res.status(409).json({
            error: "slug_taken",
            message: "Bu kısa ad kullanılıyor. Başka bir ad deneyin.",
          });
          return;
        }

        slug = slugValue;
      }

      // The only time the key is ever sent; the database keeps just its hash.
      res.status(201).json({ slug, shortUrl: `${options.baseUrl}/${slug}`, deleteKey });
    },
  );

  async function insertWithGeneratedSlug(
    url: string,
    deleteKeyHash: string,
  ): Promise<string | null> {
    for (let attempt = 0; attempt < MAX_SLUG_ATTEMPTS; attempt += 1) {
      const slug = generateSlug();
      if (await fromDatabase(() => repository.insertLink({ slug, url, deleteKeyHash }))) {
        return slug;
      }
    }
    return null;
  }

  app.get("/api/links", routeLabel("list"), async (req, res) => {
    const token = readBearerToken(req);
    if (token === null || !tokensMatch(token, options.adminToken)) {
      res.setHeader("WWW-Authenticate", "Bearer");
      res.status(401).json({
        error: "unauthorized",
        message: "Geçersiz veya eksik yönetim belirteci.",
      });
      return;
    }

    const limit = parseLimit(req.query.limit);
    if (limit === null) {
      res.status(400).json({
        error: "invalid_limit",
        message: `limit 1 ile ${MAX_PAGE_SIZE} arasında bir tam sayı olmalı.`,
      });
      return;
    }

    const rawCursor = req.query.cursor;
    const after = rawCursor === undefined ? undefined : decodeCursor(rawCursor);
    if (after === null) {
      res.status(400).json({ error: "invalid_cursor", message: "Geçersiz sayfa imleci." });
      return;
    }

    const page = await fromDatabase(() =>
      repository.listLinks(after ? { limit, after } : { limit }),
    );
    res.json({
      links: page.links.map(toListItem),
      nextCursor: page.nextCursor ? encodeCursor(page.nextCursor) : null,
    });
  });

  app.all("/api/links", (_req, res) => {
    res.setHeader("Allow", "GET, HEAD, POST");
    res.status(405).json({
      error: "method_not_allowed",
      message: "Bu metot desteklenmiyor.",
    });
  });

  // No rate limit: a 256-bit key cannot be guessed.
  app.delete("/api/links/:slug", routeLabel("delete"), async (req, res) => {
    const { slug } = req.params;
    const deleteKey = req.get("x-delete-key");
    const deleted =
      typeof slug === "string" &&
      SLUG_PATTERN.test(slug) &&
      deleteKey !== undefined &&
      DELETE_KEY_PATTERN.test(deleteKey) &&
      (await fromDatabase(() => repository.deleteLink(slug, hashDeleteKey(deleteKey))));

    if (!deleted) {
      // One answer for every cause, so it never reveals whether the link exists.
      res.status(404).json({
        error: "not_found",
        message: "Bağlantı bulunamadı veya silme anahtarı geçersiz.",
      });
      return;
    }

    res.status(204).end();
  });

  app.all("/api/links/:slug", (_req, res) => {
    res.setHeader("Allow", "DELETE");
    res.status(405).json({
      error: "method_not_allowed",
      message: "Bu metot desteklenmiyor.",
    });
  });

  app.use("/api", (_req, res) => {
    res.status(404).json({
      error: "not_found",
      message: "API yolu bulunamadı.",
    });
  });

  // Stats convention: /{slug}+
  app.get(/^\/([A-Za-z0-9_-]{3,32})\+$/, routeLabel("stats"), async (req, res) => {
    const slug = req.params[0] ?? "";
    const days = lastUtcDays(STATS_DAYS);
    const stats = await fromDatabase(() =>
      repository.getStats(slug, days[0] ?? "", days.at(-1) ?? ""),
    );
    if (!stats) {
      sendNotFound(res);
      return;
    }

    res.type("html").send(statsPage(stats.link, stats.daily, days));
  });

  app.get("/:slug", routeLabel("redirect"), async (req, res) => {
    const slug = req.params.slug;
    if (typeof slug !== "string" || !SLUG_PATTERN.test(slug)) {
      sendNotFound(res);
      return;
    }

    const link = await fromDatabase(() => repository.getLink(slug));
    if (!link || !isSafeRedirectUrl(link.url, ownHosts)) {
      sendNotFound(res);
      return;
    }

    // Awaited before responding: a serverless instance may freeze right after.
    if (req.method !== "HEAD" && !isPrefetch(req)) {
      const counted = await fromDatabase(() =>
        repository.recordClick(link.slug, link.url, new Date()),
      );
      // Deleted, or deleted and reused, since it was read: the old URL is stale.
      if (!counted) {
        sendNotFound(res);
        return;
      }
    }

    res.redirect(302, link.url);
  });

  app.use((_req, res) => {
    sendNotFound(res);
  });

  // Express recognises error middleware by its four parameters.
  app.use((error: unknown, req: Request, res: Response, _next: NextFunction) => {
    if (res.headersSent) {
      // Express would print the raw error, so end the broken response here.
      logEvent(res, "response_interrupted", error);
      res.destroy();
      return;
    }

    const wantsJson = /^\/(?:api(?:\/|$)|healthz\/?$)/.test(req.path);

    if (error instanceof DatabaseUnavailableError) {
      logEvent(res, "database_unavailable", error.cause);
      res.setHeader("Retry-After", String(UNAVAILABLE_RETRY_SECONDS));
      res.status(503);
      if (wantsJson) {
        res.json({
          error: "service_unavailable",
          message: "Hizmet şu anda kullanılamıyor. Lütfen biraz sonra tekrar deneyin.",
        });
      } else {
        res.type("html").send(serviceUnavailablePage());
      }
      return;
    }

    const status = readClientErrorStatus(error);
    if (status !== null) {
      if (wantsJson) {
        const publicError = describeBodyError(readStringProperty(error, "type"));
        res.status(publicError.status ?? status).json({
          error: publicError.error,
          message: publicError.message,
        });
      } else {
        // Malformed percent-encoding in the path cannot name an existing link.
        sendNotFound(res);
      }
      return;
    }

    logEvent(res, "internal_error", error);
    res.status(500);
    if (wantsJson) {
      res.json({ error: "internal_error", message: "Beklenmeyen bir hata oluştu." });
    } else {
      res.type("html").send(serverErrorPage());
    }
  });

  return app;
}

/** Names the route in logs so that paths, which contain slugs, stay out of them. */
function routeLabel(label: string) {
  return (_req: Request, res: Response, next: NextFunction): void => {
    res.locals.route = label;
    next();
  };
}

function requireJson(req: Request, res: Response, next: NextFunction): void {
  if (!req.is("application/json")) {
    res.status(415).json({
      error: "unsupported_media_type",
      message: "İstek gövdesi application/json olmalı.",
    });
    return;
  }
  next();
}

/** Bodies without a declared size are still capped by the JSON parser. */
function rejectDeclaredOversize(req: Request, res: Response, next: NextFunction): void {
  if (Number(req.headers["content-length"] ?? 0) > MAX_BODY_BYTES) {
    const { error, message } = describeBodyError("entity.too.large");
    res.status(413).json({ error, message });
    return;
  }
  next();
}

/** Browsers may fetch a link before, or without, the visitor following it. */
function isPrefetch(req: Request): boolean {
  return ["sec-purpose", "purpose", "x-moz"].some((name) =>
    req.get(name)?.toLowerCase().includes("prefetch"),
  );
}

function sendNotFound(res: Response): void {
  res.status(404).type("html").send(notFoundPage());
}

async function fromDatabase<T>(operation: () => Promise<T>): Promise<T> {
  try {
    return await operation();
  } catch (error) {
    throw new DatabaseUnavailableError("Database operation failed", { cause: error });
  }
}

function describeBodyError(type: string | undefined): {
  status?: number;
  error: string;
  message: string;
} {
  switch (type) {
    case "entity.too.large":
      return { status: 413, error: "payload_too_large", message: "İstek gövdesi çok büyük." };
    case "entity.parse.failed":
      return {
        status: 400,
        error: "invalid_json",
        message: "İstek gövdesi geçerli JSON değil.",
      };
    case "charset.unsupported":
      return {
        status: 415,
        error: "unsupported_charset",
        message: "Desteklenmeyen karakter kodlaması.",
      };
    default:
      return { error: "bad_request", message: "İstek işlenemedi." };
  }
}

function toListItem(link: LinkRecord) {
  return {
    slug: link.slug,
    url: link.url,
    clicks: link.clicks,
    createdAt: link.createdAt.toISOString(),
    lastClickedAt: link.lastClickedAt?.toISOString() ?? null,
  };
}

function parseLimit(raw: unknown): number | null {
  if (raw === undefined) return DEFAULT_PAGE_SIZE;
  if (typeof raw !== "string" || !/^\d{1,3}$/.test(raw)) return null;
  const limit = Number(raw);
  return limit >= 1 && limit <= MAX_PAGE_SIZE ? limit : null;
}

function encodeCursor(cursor: LinkCursor): string {
  return Buffer.from(`${cursor.createdAt.getTime()}.${cursor.slug}`).toString("base64url");
}

function decodeCursor(raw: unknown): LinkCursor | null {
  if (typeof raw !== "string" || !/^[A-Za-z0-9_-]{1,80}$/.test(raw)) return null;

  const decoded = Buffer.from(raw, "base64url").toString("utf8");
  const match = /^(\d{1,14})\.([A-Za-z0-9_-]{3,32})$/.exec(decoded);
  if (!match?.[1] || !match[2]) return null;
  return { createdAt: new Date(Number(match[1])), slug: match[2] };
}

function readBearerToken(req: Request): string | null {
  return /^Bearer +(\S+)$/i.exec(req.headers.authorization ?? "")?.[1] ?? null;
}

/** A plain hash is enough: the key is random, so there is nothing to brute-force. */
function hashDeleteKey(deleteKey: string): string {
  return createHash("sha256").update(deleteKey).digest("hex");
}

function tokensMatch(provided: string, expected: string): boolean {
  const providedHash = createHash("sha256").update(provided).digest();
  const expectedHash = createHash("sha256").update(expected).digest();
  return timingSafeEqual(providedHash, expectedHash);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Error messages can contain connection strings or destination URLs, so only
 * the name and code are logged, and only when they look like identifiers.
 */
function logEvent(res: Response, event: string, error?: unknown): void {
  console.error(
    JSON.stringify({
      event,
      route: res.locals.route ?? "other",
      requestId: res.locals.requestId,
      errorName: readIdentifier(error, "name"),
      errorCode: readIdentifier(error, "code"),
    }),
  );
}

function readIdentifier(error: unknown, key: string): string | undefined {
  const value = readStringProperty(error, key);
  return value && /^[A-Za-z0-9_]{1,64}$/.test(value) ? value : undefined;
}

function readStringProperty(error: unknown, key: string): string | undefined {
  if (typeof error !== "object" || error === null) return undefined;
  const value: unknown = Reflect.get(error, key);
  return typeof value === "string" ? value : undefined;
}

function readClientErrorStatus(error: unknown): number | null {
  if (typeof error !== "object" || error === null) return null;
  const status: unknown = Reflect.get(error, "status");
  return typeof status === "number" && status >= 400 && status < 500 ? status : null;
}
