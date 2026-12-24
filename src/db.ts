import { rootCertificates } from "node:tls";
import { PrismaPg } from "@prisma/adapter-pg";
import pg from "pg";
import type { LinkRecord, LinkRepository } from "./contracts.ts";
import { Prisma, PrismaClient } from "./generated/prisma/client.ts";
import type { Link } from "./generated/prisma/client.ts";

/**
 * Public root certificate that signs Supabase's database and pooler
 * certificates. It is not in Node's trust store, so verification fails without
 * it. Source: https://supabase-downloads.s3-ap-southeast-1.amazonaws.com/prod/ssl/prod-ca-2021.crt
 * (also under Database Settings > SSL Configuration). Expires 2031-04-26.
 */
const SUPABASE_ROOT_CA = `-----BEGIN CERTIFICATE-----
MIIDxDCCAqygAwIBAgIUbLxMod62P2ktCiAkxnKJwtE9VPYwDQYJKoZIhvcNAQEL
BQAwazELMAkGA1UEBhMCVVMxEDAOBgNVBAgMB0RlbHdhcmUxEzARBgNVBAcMCk5l
dyBDYXN0bGUxFTATBgNVBAoMDFN1cGFiYXNlIEluYzEeMBwGA1UEAwwVU3VwYWJh
c2UgUm9vdCAyMDIxIENBMB4XDTIxMDQyODEwNTY1M1oXDTMxMDQyNjEwNTY1M1ow
azELMAkGA1UEBhMCVVMxEDAOBgNVBAgMB0RlbHdhcmUxEzARBgNVBAcMCk5ldyBD
YXN0bGUxFTATBgNVBAoMDFN1cGFiYXNlIEluYzEeMBwGA1UEAwwVU3VwYWJhc2Ug
Um9vdCAyMDIxIENBMIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAqQXW
QyHOB+qR2GJobCq/CBmQ40G0oDmCC3mzVnn8sv4XNeWtE5XcEL0uVih7Jo4Dkx1Q
DmGHBH1zDfgs2qXiLb6xpw/CKQPypZW1JssOTMIfQppNQ87K75Ya0p25Y3ePS2t2
GtvHxNjUV6kjOZjEn2yWEcBdpOVCUYBVFBNMB4YBHkNRDa/+S4uywAoaTWnCJLUi
cvTlHmMw6xSQQn1UfRQHk50DMCEJ7Cy1RxrZJrkXXRP3LqQL2ijJ6F4yMfh+Gyb4
O4XajoVj/+R4GwywKYrrS8PrSNtwxr5StlQO8zIQUSMiq26wM8mgELFlS/32Uclt
NaQ1xBRizkzpZct9DwIDAQABo2AwXjALBgNVHQ8EBAMCAQYwHQYDVR0OBBYEFKjX
uXY32CztkhImng4yJNUtaUYsMB8GA1UdIwQYMBaAFKjXuXY32CztkhImng4yJNUt
aUYsMA8GA1UdEwEB/wQFMAMBAf8wDQYJKoZIhvcNAQELBQADggEBAB8spzNn+4VU
tVxbdMaX+39Z50sc7uATmus16jmmHjhIHz+l/9GlJ5KqAMOx26mPZgfzG7oneL2b
VW+WgYUkTT3XEPFWnTp2RJwQao8/tYPXWEJDc0WVQHrpmnWOFKU/d3MqBgBm5y+6
jB81TU/RG2rVerPDWP+1MMcNNy0491CTL5XQZ7JfDJJ9CCmXSdtTl4uUQnSuv/Qx
Cea13BX2ZgJc7Au30vihLhub52De4P/4gonKsNHYdbWjg7OWKwNv/zitGDVDB9Y2
CMTyZKG3XEu5Ghl1LEnI3QmEKsqaCLv12BnVjbkSeZsMnevJPs1Ye6TjjJwdik5P
o/bKiIz+Fq8=
-----END CERTIFICATE-----`;

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

/**
 * TLS is always verified for remote hosts. pg lets TLS parameters in the URL
 * override the `ssl` option, so they are removed: a pasted `sslmode=no-verify`
 * or `sslmode=disable` cannot weaken the connection.
 */
export function createPool(connectionString: string): pg.Pool {
  let url: URL;
  try {
    url = new URL(connectionString);
  } catch {
    // The original error carries the input, which contains the password.
    throw new Error("The database connection string is not a valid URL.");
  }
  // "host" would redirect the connection after the loopback check below.
  for (const key of [...url.searchParams.keys()]) {
    if (/^(ssl|uselibpqcompat$|host$)/i.test(key)) url.searchParams.delete(key);
  }

  const pool = new pg.Pool({
    connectionString: url.href,
    ssl: LOOPBACK_HOSTS.has(url.hostname)
      ? false
      : { ca: [...rootCertificates, SUPABASE_ROOT_CA], rejectUnauthorized: true },
    max: 3,
    connectionTimeoutMillis: 3_000,
    idleTimeoutMillis: 5_000,
    query_timeout: 5_000,
  });
  // An idle connection dropped by the server must not crash the process.
  // Only the code is logged, because messages can name the host or user.
  pool.on("error", (error) => {
    const { code } = error as NodeJS.ErrnoException;
    const safeCode = typeof code === "string" && /^[A-Za-z0-9_]{1,64}$/.test(code) ? code : "unknown";
    console.error("[db] idle connection error:", safeCode);
  });
  return pool;
}

/** Connects lazily: nothing touches the network until the first query. */
export function createRepository(connectionString: string): {
  repository: LinkRepository;
  close(): Promise<void>;
} {
  const pool = createPool(connectionString);
  const prisma = new PrismaClient({
    adapter: new PrismaPg(pool),
    // No read needs the hash, so it never leaves the database.
    omit: { link: { deleteKeyHash: true } },
  });

  const repository: LinkRepository = {
    async insertLink({ slug, url, deleteKeyHash }) {
      try {
        await prisma.link.create({ data: { slug, url, deleteKeyHash }, select: { slug: true } });
        return true;
      } catch (error) {
        // The primary key is the only unique constraint on links.
        if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") {
          return false;
        }
        throw error;
      }
    },

    async deleteLink(slug, deleteKeyHash) {
      // Day buckets go with the link through ON DELETE CASCADE.
      const { count } = await prisma.link.deleteMany({ where: { slug, deleteKeyHash } });
      return count > 0;
    },

    async getLink(slug) {
      const link = await prisma.link.findUnique({ where: { slug } });
      return link ? toRecord(link) : null;
    },

    async recordClick(slug, url, at) {
      const timestamp = at.toISOString();
      const day = timestamp.slice(0, 10);
      // One statement, so the total and the day bucket commit together without
      // an interactive transaction. GREATEST ignores NULL.
      const rows = await prisma.$queryRaw<Array<{ slug: string }>>`
        WITH updated AS (
          UPDATE links
          SET clicks = clicks + 1,
              last_clicked_at = GREATEST(last_clicked_at, ${timestamp}::text::timestamptz)
          WHERE slug = ${slug} AND url = ${url}
          RETURNING slug
        )
        INSERT INTO clicks_by_day (slug, day, count)
        SELECT slug, ${day}::text::date, 1 FROM updated
        ON CONFLICT (slug, day) DO UPDATE SET count = clicks_by_day.count + 1
        RETURNING slug`;
      return rows.length > 0;
    },

    async getStats(slug, firstDay, lastDay) {
      const row = await prisma.link.findUnique({
        where: { slug },
        include: {
          days: { where: { day: { gte: utcDay(firstDay), lte: utcDay(lastDay) } } },
        },
      });
      if (!row) return null;

      return {
        link: toRecord(row),
        daily: new Map(
          row.days.map(({ day, count }) => [
            day.toISOString().slice(0, 10),
            toSafeNumber(count),
          ]),
        ),
      };
    },

    async listLinks({ limit, after }) {
      const rows = await prisma.link.findMany({
        ...(after && {
          where: {
            OR: [
              { createdAt: { lt: after.createdAt } },
              { createdAt: after.createdAt, slug: { gt: after.slug } },
            ],
          },
        }),
        orderBy: [{ createdAt: "desc" }, { slug: "asc" }],
        take: limit + 1,
      });

      const links = rows.slice(0, limit).map(toRecord);
      const last = links.at(-1);
      return {
        links,
        nextCursor:
          rows.length > limit && last ? { createdAt: last.createdAt, slug: last.slug } : null,
      };
    },

    async ping() {
      await prisma.$queryRaw`SELECT 1`;
    },
  };

  return {
    repository,
    async close() {
      await prisma.$disconnect();
      await pool.end();
    },
  };
}

function utcDay(day: string): Date {
  return new Date(`${day}T00:00:00.000Z`);
}

function toRecord(link: Omit<Link, "deleteKeyHash">): LinkRecord {
  return {
    slug: link.slug,
    url: link.url,
    createdAt: link.createdAt,
    clicks: toSafeNumber(link.clicks),
    lastClickedAt: link.lastClickedAt,
  };
}

function toSafeNumber(value: bigint): number {
  const result = Number(value);
  if (!Number.isSafeInteger(result)) throw new RangeError("Counter exceeds the safe integer range.");
  return result;
}
