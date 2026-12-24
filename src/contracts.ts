import type { Request } from "express";

export interface LinkRecord {
  slug: string;
  url: string;
  createdAt: Date;
  clicks: number;
  lastClickedAt: Date | null;
}

export interface LinkCursor {
  createdAt: Date;
  slug: string;
}

export interface LinkStats {
  link: LinkRecord;
  /** UTC day key (YYYY-MM-DD) to click count; days without clicks are absent. */
  daily: Map<string, number>;
}

/** Every method rejects when the database is unavailable. */
export interface LinkRepository {
  /** Resolves false only when the slug is already taken. */
  insertLink(link: { slug: string; url: string; deleteKeyHash: string }): Promise<boolean>;
  /** Atomic. Resolves false when no link has both this slug and this hash. */
  deleteLink(slug: string, deleteKeyHash: string): Promise<boolean>;
  getLink(slug: string): Promise<LinkRecord | null>;
  /**
   * Atomically bumps the total and the UTC day bucket. Resolves false when no
   * link has both this slug and this URL, because a slug can be deleted and
   * reused after it was read.
   */
  recordClick(slug: string, url: string, at: Date): Promise<boolean>;
  /** Reads the link and its buckets for the inclusive UTC day range. */
  getStats(slug: string, firstDay: string, lastDay: string): Promise<LinkStats | null>;
  /** Newest first, then slug ascending. */
  listLinks(options: {
    limit: number;
    after?: LinkCursor;
  }): Promise<{ links: LinkRecord[]; nextCursor: LinkCursor | null }>;
  ping(): Promise<void>;
}

export type LimitDecision = { allowed: true } | { allowed: false; retryAfterSeconds: number };

export interface CreateLimiter {
  /** Rejects when the limiter is unavailable; callers must fail closed. */
  check(clientIp: string): Promise<LimitDecision>;
}

/** Resolves null when no trustworthy client address exists. */
export type ClientIpResolver = (req: Request) => string | null;

export interface CreateAppOptions {
  repository: LinkRepository;
  limiter: CreateLimiter;
  resolveClientIp: ClientIpResolver;
  adminToken: string;
  /** Canonical origin without a trailing slash, used for every short URL. */
  baseUrl: string;
  /** Extra first-party hostnames that links may not point to. */
  ownHosts?: string[];
  /** False on previews and locally: sends noindex on every response. */
  indexable?: boolean;
}
