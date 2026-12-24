import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";

const base = (process.env.BASE_URL || "http://localhost:4200").replace(/\/+$/, "");
const outDir = fileURLToPath(new URL("../data/e2e/", import.meta.url));
const viewports = [
  { name: "desktop", width: 1100, height: 900 },
  { name: "mobile", width: 390, height: 844 },
];
const target = "https://example.com/bir-cok-uzun-baglanti?deneme=1";
const slug = `e2e-${Date.now().toString(36)}`;
const errors = [];
const steps = [];
/** Every attempted creation. The limiter allows 5 quick ones; this script makes 4. */
const created = [];
let browser;
let cleanup = [];

function expectEqual(actual, expected, label) {
  if (actual !== expected) {
    throw new Error(`${label}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
  }
}

async function step(name, run) {
  try {
    await run();
    steps.push({ name, ok: true });
  } catch (error) {
    steps.push({ name, ok: false, error: String(error).slice(0, 400) });
    throw error;
  }
}

/** Checks the current page for overflow and captures it at every width. */
async function inspect(page, name) {
  for (const { name: size, width, height } of viewports) {
    await page.setViewportSize({ width, height });
    const { scrollWidth, clientWidth } = await page.evaluate(() => ({
      scrollWidth: document.documentElement.scrollWidth,
      clientWidth: document.documentElement.clientWidth,
    }));
    await page.screenshot({ path: join(outDir, `${name}-${size}.png`), fullPage: true });
    if (scrollWidth > clientWidth) {
      throw new Error(`${name} overflows at ${width}px: ${scrollWidth} > ${clientWidth}`);
    }
  }
}

function watchErrors(page) {
  page.on("pageerror", (error) => errors.push(String(error)));
  page.on("console", (message) => {
    if (message.type() === "error") errors.push(message.text());
  });
}

/** Creates a link through the form and records its key for the cleanup. */
async function createLink(page, newSlug) {
  await page.locator("#url").fill(target);
  await page.locator("#slug").fill(newSlug);

  const record = { slug: newSlug, status: null, deleteKey: null, gone: false };
  record.reply = page
    .waitForResponse(
      (reply) => reply.request().method() === "POST" && reply.url() === `${base}/api/links`,
      { timeout: 30_000 },
    )
    .then(async (reply) => {
      record.status = reply.status();
      record.deleteKey = (await reply.json()).deleteKey ?? null;
    });
  // The cleanup waits for it again, so a failure here must not go unhandled.
  record.reply.catch(() => {});
  created.push(record);

  await page.locator("#submit").click();
  await record.reply;
  expectEqual(record.status, 201, "create status");
  await page.locator("#result").waitFor({ state: "visible", timeout: 15_000 });
  expectEqual(await page.locator("#short-url").inputValue(), `${base}/${newSlug}`, "short URL");
  return record;
}

function deleteButtonFor(page, itemSlug) {
  return page.getByRole("button", { name: `Sil: ${base}/${itemSlug}`, exact: true });
}

function itemFor(page, itemSlug) {
  return page.locator("#link-list li").filter({ has: deleteButtonFor(page, itemSlug) });
}

function deleteDialog(page) {
  return page.getByRole("dialog", { name: "Bağlantı silinsin mi?" });
}

/** Deletes through the dialog and checks that the server really dropped the link. */
async function deleteThroughDialog(page, record) {
  const dialog = deleteDialog(page);
  await deleteButtonFor(page, record.slug).click();
  await dialog.getByRole("button", { name: "Sil", exact: true }).click();
  await dialog.waitFor({ state: "hidden", timeout: 25_000 });
  await itemFor(page, record.slug).waitFor({ state: "detached" });
  expectEqual(
    await page.locator("#links-status").textContent(),
    `Bağlantı silindi: ${base}/${record.slug}`,
    "outcome text",
  );
  for (const path of [`/${record.slug}`, `/${record.slug}+`]) {
    const response = await page.request.get(`${base}${path}`, { maxRedirects: 0 });
    expectEqual(response.status(), 404, `${path} status after deletion`);
  }
  record.gone = true;
}

/** Deletes a link that a failed step left behind. Never reports the key. */
async function removeLeftover(record) {
  if (record.gone) return null;
  await record.reply.catch(() => {});
  if (record.status >= 400 && record.status < 500) return null;

  let outcome = "no delete key received";
  for (let attempt = 0; record.deleteKey && attempt < 3; attempt += 1) {
    if (attempt > 0) await sleep(2_000);
    try {
      const response = await fetch(`${base}/api/links/${record.slug}`, {
        method: "DELETE",
        headers: { "X-Delete-Key": record.deleteKey },
        signal: AbortSignal.timeout(15_000),
      });
      if (response.status === 204) return `/${record.slug}: deleted`;
      if (response.status === 404) return `/${record.slug}: already gone`;
      outcome = `failed with ${response.status}`;
    } catch {
      outcome = "request failed";
    }
  }
  process.exitCode = 1;
  return `/${record.slug}: ${outcome}; check and delete it by hand`;
}

try {
  await mkdir(outDir, { recursive: true });
  browser = await chromium.launch({ headless: true });
  const context = await browser.newContext();
  const page = await context.newPage();
  watchErrors(page);

  await step("landing renders", async () => {
    const response = await page.goto(base, { waitUntil: "networkidle" });
    expectEqual(response?.status(), 200, "landing status");
    await page.getByRole("heading", { level: 1, name: "Kısa bağlantı oluştur" }).waitFor();
    await inspect(page, "landing");
  });

  await step("invalid target shows a Turkish error", async () => {
    await page.locator("#url").fill("javascript:alert(1)");
    await page.locator("#submit").click();
    expectEqual(
      await page.locator("#form-status").textContent(),
      "Yalnızca http:// veya https:// ile başlayan geçerli bir adres girin.",
      "error text",
    );
    expectEqual(await page.locator("#url").getAttribute("aria-invalid"), "true", "aria-invalid");
    await inspect(page, "error");
  });

  let main;
  await step("creates one short link", async () => {
    main = await createLink(page, slug);
    expectEqual(await page.locator("#save-note").isVisible(), false, "save warning visible");
    await inspect(page, "result");
  });

  const item = itemFor(page, slug);

  await step("lists the created link and keeps it after a reload", async () => {
    await item.waitFor({ state: "visible" });
    await page.reload({ waitUntil: "networkidle" });
    await item.waitFor({ state: "visible" });
    expectEqual(await item.locator(".link-target").textContent(), target, "listed target");
    expectEqual(
      await item.locator(".link-short").getAttribute("href"),
      `${base}/${slug}`,
      "short link",
    );
    expectEqual(
      await item.locator(".link-stats").getAttribute("href"),
      `${base}/${slug}+`,
      "stats link",
    );
    await inspect(page, "list");
  });

  await step("redirects without following", async () => {
    const response = await page.request.get(`${base}/${slug}`, { maxRedirects: 0 });
    expectEqual(response.status(), 302, "redirect status");
    expectEqual(response.headers().location, target, "Location");
  });

  await step("stats show exactly one click", async () => {
    const response = await page.goto(`${base}/${slug}+`, { waitUntil: "networkidle" });
    expectEqual(response?.status(), 200, "stats status");
    const count = await page.locator(".metric dd").first().textContent();
    expectEqual(count?.trim(), "1", "click count");
    await inspect(page, "stats");
  });

  await step("cancelling keeps the link", async () => {
    const dialog = deleteDialog(page);
    await page.goto(base, { waitUntil: "networkidle" });
    await deleteButtonFor(page, slug).click();
    await dialog.waitFor({ state: "visible" });
    expectEqual(await page.locator("#delete-target").textContent(), `${base}/${slug}`, "named link");
    expectEqual(
      await page.evaluate(() => document.activeElement?.id),
      "delete-cancel",
      "default focus",
    );
    await inspect(page, "dialog");
    await dialog.getByRole("button", { name: "Vazgeç", exact: true }).click();
    await dialog.waitFor({ state: "hidden" });
    await item.waitFor({ state: "visible" });
    expectEqual(
      await page.evaluate(() => document.activeElement?.getAttribute("aria-label")),
      `Sil: ${base}/${slug}`,
      "restored focus",
    );
  });

  await step("confirming deletes the link", async () => {
    await deleteThroughDialog(page, main);
    expectEqual(await page.locator("#links").isVisible(), false, "empty section visible");
    await inspect(page, "deleted");
  });

  await step("two tabs keep each other's links", async () => {
    const other = await context.newPage();
    watchErrors(other);
    await other.goto(base, { waitUntil: "networkidle" });

    // At the same time on purpose: neither tab may drop the other's entry.
    const [first, second] = await Promise.all([
      createLink(page, `${slug}-a`),
      createLink(other, `${slug}-b`),
    ]);
    for (const tab of [page, other]) {
      await itemFor(tab, first.slug).waitFor({ state: "visible" });
      await itemFor(tab, second.slug).waitFor({ state: "visible" });
    }

    await deleteThroughDialog(page, first);
    await itemFor(other, first.slug).waitFor({ state: "detached" });
    for (const tab of [page, other]) {
      expectEqual(await itemFor(tab, second.slug).isVisible(), true, "remaining link visible");
    }
    const response = await page.request.get(`${base}/${second.slug}`, { maxRedirects: 0 });
    expectEqual(response.status(), 302, "remaining link status");

    await deleteThroughDialog(other, second);
    await itemFor(page, second.slug).waitFor({ state: "detached" });
    await other.close();
  });

  await step("a link that could not be stored can still be deleted", async () => {
    await page.evaluate(() => {
      const original = Storage.prototype.setItem;
      Storage.prototype.setItem = () => {
        Storage.prototype.setItem = original;
        throw new DOMException("full", "QuotaExceededError");
      };
    });
    const record = await createLink(page, `${slug}-c`);
    expectEqual(
      await page.locator("#save-note").textContent(),
      "Bu tarayıcıya kaydedilemedi; bağlantıyı yalnızca bu sayfayı kapatana veya yenileyene kadar silebilirsiniz.",
      "save warning",
    );
    expectEqual(
      await page.evaluate(
        () => Object.keys(localStorage).filter((key) => key.startsWith("kisa.link.v1.")).length,
      ),
      0,
      "stored entries",
    );
    await itemFor(page, record.slug).waitFor({ state: "visible" });
    await inspect(page, "unsaved");
    await deleteThroughDialog(page, record);
    expectEqual(await page.locator("#result").isVisible(), false, "result card visible");
  });

  await step("no console errors", () => expectEqual(errors.length, 0, "console errors"));
} catch (error) {
  process.exitCode = 1;
  if (steps.every(({ ok }) => ok)) {
    steps.push({ name: "setup", ok: false, error: String(error).slice(0, 400) });
  }
} finally {
  // Before the browser closes, because a late reply may still bring a key.
  cleanup = (await Promise.all(created.map(removeLeftover))).filter(Boolean);
  await browser?.close();
}

console.log(JSON.stringify({ base, slug, steps, errors, cleanup }, null, 2));
