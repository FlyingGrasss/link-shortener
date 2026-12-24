import { mkdir } from "node:fs/promises";
import { join } from "node:path";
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
let browser;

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

try {
  await mkdir(outDir, { recursive: true });
  browser = await chromium.launch({ headless: true });
  const page = await browser.newPage();
  page.on("pageerror", (error) => errors.push(String(error)));
  page.on("console", (message) => {
    if (message.type() === "error") errors.push(message.text());
  });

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

  await step("creates one short link", async () => {
    await page.locator("#url").fill(target);
    await page.locator("#slug").fill(slug);
    await page.locator("#submit").click();
    await page.locator("#result").waitFor({ state: "visible", timeout: 15_000 });
    expectEqual(await page.locator("#short-url").inputValue(), `${base}/${slug}`, "short URL");
    await inspect(page, "result");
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

  await step("no console errors", () => expectEqual(errors.length, 0, "console errors"));
} catch (error) {
  process.exitCode = 1;
  if (steps.every(({ ok }) => ok)) {
    steps.push({ name: "setup", ok: false, error: String(error).slice(0, 400) });
  }
} finally {
  await browser?.close();
}

console.log(JSON.stringify({ base, slug, steps, errors }, null, 2));
