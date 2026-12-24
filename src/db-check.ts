/**
 * Checks the real repository against a migrated Postgres database.
 * Uses TEST_DATABASE_URL only and deletes only the rows it created.
 */
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { loadEnvFile } from "node:process";
import type { LinkCursor } from "./contracts.ts";
import { createPool, createRepository } from "./db.ts";

if (existsSync(".env")) loadEnvFile(".env");

const connectionString = process.env.TEST_DATABASE_URL;
if (!connectionString) {
  console.error("TEST_DATABASE_URL is not set.");
  process.exit(1);
}

const prefix = `zzcheck-${randomBytes(6).toString("hex")}-`;
const target = "https://example.com/db-check";
const zoneSlug = `${prefix}zone`;
const raceSlug = `${prefix}race`;
const missingSlug = `${prefix}missing`;
const pageSlugs = ["a", "b", "c", "d", "e"].map((suffix) => `${prefix}${suffix}`);
const ownSlugs = [zoneSlug, raceSlug, ...pageSlugs];
const deleteKeyHash = randomBytes(32).toString("hex");
const wrongKeyHash = randomBytes(32).toString("hex");

const { repository, close } = createRepository(connectionString);
const pool = createPool(connectionString);

try {
  await repository.ping();

  // @prisma/adapter-pg drops timestamptz offsets, so a session that is not UTC
  // would shift this instant on the way back.
  const instant = new Date("2026-01-15T12:34:56.789Z");
  assert.equal(await repository.insertLink({ slug: zoneSlug, url: target, deleteKeyHash }), true);
  assert.equal(await repository.recordClick(zoneSlug, target, instant), true);
  assert.equal(
    (await repository.getLink(zoneSlug))?.lastClickedAt?.toISOString(),
    instant.toISOString(),
    "The repository's session time zone is not UTC",
  );
  pass("timestamps round-trip through the repository in UTC");

  const inserts = await Promise.all(
    Array.from({ length: 10 }, () =>
      repository.insertLink({ slug: raceSlug, url: target, deleteKeyHash }),
    ),
  );
  assert.equal(inserts.filter(Boolean).length, 1);
  pass("duplicate slug race has exactly one winner");

  const created = await repository.getLink(raceSlug);
  assert.ok(created);
  assert.equal(created.url, target);
  assert.equal(created.clicks, 0);
  assert.equal(created.lastClickedAt, null);
  assert.ok(Math.abs(Date.now() - created.createdAt.getTime()) < 5 * 60_000);
  pass("new link reads back correctly");

  const day = "2026-01-15";
  const nextDay = "2026-01-16";
  // Ten clicks fall before midnight and ten from midnight on.
  const base = Date.parse(`${day}T23:59:59.990Z`);
  const clicks = await Promise.all(
    Array.from({ length: 20 }, (_, index) =>
      repository.recordClick(raceSlug, target, new Date(base + index)),
    ),
  );
  assert.ok(clicks.every(Boolean));
  const stats = await repository.getStats(raceSlug, day, nextDay);
  assert.equal(stats?.link.clicks, 20);
  assert.deepEqual(
    stats?.daily,
    new Map([
      [day, 10],
      [nextDay, 10],
    ]),
  );
  assert.equal(stats?.link.lastClickedAt?.getTime(), base + 19);
  pass("20 parallel clicks across UTC midnight give 20 in total and 10 per day");

  assert.equal(await repository.recordClick(raceSlug, target, new Date(base - 60_000)), true);
  assert.equal((await repository.getLink(raceSlug))?.lastClickedAt?.getTime(), base + 19);
  pass("an older click never moves last_clicked_at backwards");

  assert.equal(
    await repository.recordClick(raceSlug, "https://example.com/replaced", new Date(base)),
    false,
  );
  const unchanged = await repository.getStats(raceSlug, day, nextDay);
  assert.equal(unchanged?.link.clicks, 21);
  assert.deepEqual(
    unchanged?.daily,
    new Map([
      [day, 11],
      [nextDay, 10],
    ]),
  );
  pass("a click for another URL is not counted");

  for (const slug of pageSlugs) {
    assert.equal(await repository.insertLink({ slug, url: target, deleteKeyHash }), true);
  }
  // Far in the future, so these rows sort before any real link.
  await pool.query("UPDATE links SET created_at = $1::timestamptz WHERE slug = ANY($2::text[])", [
    "2999-01-01T00:00:00.123Z",
    pageSlugs,
  ]);
  const seen: string[] = [];
  let after: LinkCursor | undefined;
  while (seen.length < pageSlugs.length) {
    const page = await repository.listLinks({ limit: 2, ...(after && { after }) });
    assert.ok(page.links.length > 0);
    seen.push(...page.links.map((link) => link.slug));
    if (!page.nextCursor) break;
    after = page.nextCursor;
  }
  assert.deepEqual(seen.slice(0, pageSlugs.length), pageSlugs);
  pass("pagination over equal timestamps has no gaps or repeats");

  assert.equal(await repository.getLink(missingSlug), null);
  assert.equal(await repository.getStats(missingSlug, day, day), null);
  assert.equal(await repository.recordClick(missingSlug, target, new Date()), false);
  assert.equal(await repository.deleteLink(missingSlug, deleteKeyHash), false);
  pass("missing slug returns null or false");

  assert.equal(await repository.deleteLink(raceSlug, wrongKeyHash), false);
  assert.equal((await repository.getLink(raceSlug))?.clicks, 21);
  assert.equal(await countDays(raceSlug), 2);
  pass("a wrong delete key deletes nothing");

  // Same state as a link created before delete keys existed.
  await pool.query("UPDATE links SET delete_key_hash = NULL WHERE slug = $1", [zoneSlug]);
  assert.equal(await repository.deleteLink(zoneSlug, deleteKeyHash), false);
  assert.ok(await repository.getLink(zoneSlug));
  pass("a link without a delete key hash cannot be deleted");

  const deletes = await Promise.all(
    Array.from({ length: 10 }, () => repository.deleteLink(raceSlug, deleteKeyHash)),
  );
  assert.equal(deletes.filter(Boolean).length, 1);
  assert.equal(await repository.getLink(raceSlug), null);
  assert.equal(await countDays(raceSlug), 0);
  assert.ok(await repository.getLink(pageSlugs[0] ?? ""));
  pass("parallel deletes have exactly one winner and take the click rows along");

  console.log("\nDatabase check passed.");
} catch (error) {
  console.error("\nDatabase check failed:", error);
  process.exitCode = 1;
} finally {
  try {
    // Day buckets go with their link through ON DELETE CASCADE.
    await pool.query("DELETE FROM links WHERE slug = ANY($1::text[])", [ownSlugs]);
  } catch (error) {
    console.error(`Cleanup failed; delete slugs starting with ${prefix} by hand:`, error);
    process.exitCode = 1;
  }
  await Promise.allSettled([pool.end(), close()]);
}

async function countDays(slug: string): Promise<number> {
  const { rowCount } = await pool.query("SELECT 1 FROM clicks_by_day WHERE slug = $1", [slug]);
  return rowCount ?? 0;
}

function pass(message: string): void {
  console.log(`ok  ${message}`);
}
