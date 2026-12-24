import { createHash } from "node:crypto";
import { once } from "node:events";
import { request as httpRequest } from "node:http";
import type { IncomingHttpHeaders } from "node:http";
import type { AddressInfo } from "node:net";
import type { Request } from "express";
import { canonicalizeIp, createClientIpResolver } from "./client-ip.ts";
import { resolveConfig } from "./config.ts";
import type {
  CreateLimiter,
  LimitDecision,
  LinkRecord,
  LinkRepository,
} from "./contracts.ts";
import { createApp } from "./create-app.ts";
import { createUpstashLimiter } from "./rate-limit.ts";
import { generateSlug, isReservedSlug } from "./slug.ts";
import { utcDayKey } from "./time.ts";

const TARGET_URL = "https://example.com/hello?x=1&y=2";
const ADMIN_TOKEN = "smoke-token-with-enough-length";
const BASE_URL = "https://kisa.test";
/** Refused both when a link is created and when a stored one is followed. */
const OWN_URLS = [
  `${BASE_URL}/abc`,
  "http://www.kisa.test:8080/abc",
  "https://KISA.test./abc",
  "https://kisa-git-main.vercel.app/abc",
  "https://link-shortener-murex-eta.vercel.app/abc",
  "https://link-shortener-flyinggrasss-projects.vercel.app/abc",
  "https://link-shortener-a1b2c3d4e-flyinggrasss-projects.vercel.app/abc",
  "https://LINK-shortener-git-main-flyinggrasss-projects.vercel.app./abc",
];

function check(condition: boolean, message: string): void {
  if (!condition) throw new Error(message);
  console.log(`  ✓ ${message}`);
}

function checkEqual(actual: unknown, expected: unknown, message: string): void {
  if (actual !== expected) {
    throw new Error(`${message} (beklenen: ${String(expected)}, gerçek: ${String(actual)})`);
  }
  console.log(`  ✓ ${message}`);
}

/** In-memory repository; `down` makes every call reject like a lost database. */
class FakeRepository implements LinkRepository {
  readonly links = new Map<string, LinkRecord>();
  readonly daily = new Map<string, Map<string, number>>();
  /** Seeded links have no entry, like links from before delete keys existed. */
  readonly deleteKeyHashes = new Map<string, string>();
  down = false;
  insertCalls = 0;

  private assertUp(): void {
    if (this.down) {
      throw Object.assign(new Error("postgres://user:db-secret@db.internal/links"), {
        code: "ECONNREFUSED",
      });
    }
  }

  async insertLink(link: Parameters<LinkRepository["insertLink"]>[0]): Promise<boolean> {
    this.insertCalls += 1;
    this.assertUp();
    if (this.links.has(link.slug)) return false;
    this.seed(link.slug, link.url, new Date());
    this.deleteKeyHashes.set(link.slug, link.deleteKeyHash);
    return true;
  }

  async deleteLink(slug: string, deleteKeyHash: string): Promise<boolean> {
    this.assertUp();
    if (this.deleteKeyHashes.get(slug) !== deleteKeyHash) return false;
    this.deleteKeyHashes.delete(slug);
    this.daily.delete(slug);
    return this.links.delete(slug);
  }

  seed(slug: string, url: string, createdAt: Date): void {
    this.links.set(slug, { slug, url, createdAt, clicks: 0, lastClickedAt: null });
  }

  async getLink(slug: string): Promise<LinkRecord | null> {
    this.assertUp();
    return this.links.get(slug) ?? null;
  }

  async recordClick(slug: string, url: string, at: Date): Promise<boolean> {
    // Slow on purpose: the count is only exact if the redirect awaits it.
    await new Promise((resolve) => setTimeout(resolve, 20));
    this.assertUp();
    const link = this.links.get(slug);
    if (!link || link.url !== url) return false;
    link.clicks += 1;
    link.lastClickedAt = at;
    const days = this.daily.get(slug) ?? new Map<string, number>();
    const day = utcDayKey(at.getTime());
    days.set(day, (days.get(day) ?? 0) + 1);
    this.daily.set(slug, days);
    return true;
  }

  async getStats(slug: string, firstDay: string, lastDay: string) {
    this.assertUp();
    const link = this.links.get(slug);
    if (!link) return null;
    const days = [...(this.daily.get(slug) ?? [])].filter(
      ([day]) => day >= firstDay && day <= lastDay,
    );
    return { link, daily: new Map(days) };
  }

  async listLinks({ limit, after }: Parameters<LinkRepository["listLinks"]>[0]) {
    this.assertUp();
    const rows = [...this.links.values()]
      .sort(
        (a, b) =>
          b.createdAt.getTime() - a.createdAt.getTime() || (a.slug < b.slug ? -1 : 1),
      )
      .filter((link) => {
        if (!after) return true;
        const difference = link.createdAt.getTime() - after.createdAt.getTime();
        return difference < 0 || (difference === 0 && link.slug > after.slug);
      });
    const links = rows.slice(0, limit);
    const last = links.at(-1);
    return {
      links,
      nextCursor:
        rows.length > limit && last ? { createdAt: last.createdAt, slug: last.slug } : null,
    };
  }

  async ping(): Promise<void> {
    this.assertUp();
  }
}

class FakeLimiter implements CreateLimiter {
  mode: "allow" | "deny" | "down" = "allow";
  calls = 0;

  async check(): Promise<LimitDecision> {
    this.calls += 1;
    if (this.mode === "down") throw new Error("https://limiter-secret.invalid");
    return this.mode === "deny" ? { allowed: false, retryAfterSeconds: 7 } : { allowed: true };
  }
}

interface Reply {
  status: number;
  headers: IncomingHttpHeaders;
  text: string;
  json: Record<string, unknown>;
}

interface SendOptions {
  method?: string;
  headers?: Record<string, string>;
  body?: string;
}

/** node:http instead of fetch, because the tests need to spoof Host. */
function createClient(port: number) {
  const send = (path: string, options: SendOptions = {}): Promise<Reply> =>
    new Promise((resolve, reject) => {
      const req = httpRequest(
        {
          host: "127.0.0.1",
          port,
          path,
          method: options.method ?? "GET",
          headers: options.headers ?? {},
          agent: false,
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on("data", (chunk: Buffer) => chunks.push(chunk));
          res.on("error", reject);
          res.on("end", () => {
            const text = Buffer.concat(chunks).toString("utf8");
            const isJson = String(res.headers["content-type"]).includes("application/json");
            resolve({
              status: res.statusCode ?? 0,
              headers: res.headers,
              text,
              json: isJson && text ? (JSON.parse(text) as Record<string, unknown>) : {},
            });
          });
        },
      );
      req.on("error", reject);
      req.end(options.body);
    });

  const create = (body: unknown, headers: Record<string, string> = {}): Promise<Reply> =>
    send("/api/links", {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: typeof body === "string" ? body : JSON.stringify(body),
    });

  const list = (query = ""): Promise<Reply> =>
    send(`/api/links${query}`, { headers: { authorization: `Bearer ${ADMIN_TOKEN}` } });

  return { send, create, list };
}

async function withApp(
  options: { indexable: boolean },
  run: (context: {
    client: ReturnType<typeof createClient>;
    repository: FakeRepository;
    limiter: FakeLimiter;
    setClientIp: (ip: string | null) => void;
  }) => Promise<void>,
): Promise<void> {
  const repository = new FakeRepository();
  const limiter = new FakeLimiter();
  let clientIp: string | null = "203.0.113.7";
  const app = createApp({
    repository,
    limiter,
    resolveClientIp: () => clientIp,
    adminToken: ADMIN_TOKEN,
    baseUrl: BASE_URL,
    ownHosts: ["kisa-git-main.vercel.app"],
    indexable: options.indexable,
  });
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");

  try {
    await run({
      client: createClient((server.address() as AddressInfo).port),
      repository,
      limiter,
      setClientIp: (ip) => {
        clientIp = ip;
      },
    });
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

/** Collects console.error output while `run` executes. */
async function captureLogs(run: () => Promise<void>): Promise<string> {
  const original = console.error;
  const lines: string[] = [];
  console.error = (...args: unknown[]) => {
    lines.push(args.map(String).join(" "));
  };
  try {
    await run();
  } finally {
    console.error = original;
  }
  return lines.join("\n");
}

async function testCreateAndRedirect(): Promise<void> {
  console.log("\nOluşturma, yönlendirme, istatistik");
  await withApp({ indexable: true }, async ({ client, repository }) => {
    const created = await client.create({ url: TARGET_URL }, { host: "evil.example" });
    checkEqual(created.status, 201, "POST /api/links 201 döndü");
    const slug = String(created.json.slug);
    check(/^[A-Za-z0-9]{6}$/.test(slug), "6 karakterlik base62 slug üretildi");
    checkEqual(
      created.json.shortUrl,
      `${BASE_URL}/${slug}`,
      "shortUrl BASE_URL kullanıyor, sahte Host yok sayılıyor",
    );
    checkEqual(Object.keys(created.json).join(), "slug,shortUrl,deleteKey", "201 yanıt biçimi doğru");

    for (const attempt of [1, 2]) {
      const redirect = await client.send(`/${slug}`);
      checkEqual(redirect.status, 302, `${attempt}. yönlendirme 302 döndü`);
      checkEqual(redirect.headers.location, TARGET_URL, `${attempt}. Location doğru`);
      checkEqual(repository.links.get(slug)?.clicks, attempt, `Sayaç hemen ${attempt} oldu`);
    }

    const head = await client.send(`/${slug}`, { method: "HEAD" });
    checkEqual(head.status, 302, "HEAD 302 döndü");
    checkEqual(repository.links.get(slug)?.clicks, 2, "HEAD tıklama saymıyor");

    const prefetches: Array<Record<string, string>> = [
      { "sec-purpose": "prefetch" },
      { "sec-purpose": "prefetch;prerender" },
      { purpose: "Prefetch" },
      { "x-moz": "prefetch" },
    ];
    for (const headers of prefetches) {
      const label = Object.entries(headers).join().replace(",", ": ");
      const prefetch = await client.send(`/${slug}`, { headers });
      checkEqual(prefetch.status, 302, `${label} 302 döndü`);
      checkEqual(prefetch.headers.location, TARGET_URL, `${label} Location doğru`);
      checkEqual(repository.links.get(slug)?.clicks, 2, `${label} tıklama saymıyor`);
    }

    const stats = await client.send(`/${slug}+`);
    checkEqual(stats.status, 200, "İstatistik sayfası 200 döndü");
    check(stats.text.includes("Bağlantı istatistikleri"), "İstatistik başlığı Türkçe");
    check(
      stats.text.includes("https://example.com/hello?x=1&amp;y=2"),
      "İstatistik sayfası hedef URL'yi kaçırıyor",
    );
    check(stats.text.includes("<dd>2</dd>"), "İstatistik sayfası 2 tıklama gösteriyor");

    const custom = await client.create({ url: "https://example.com/ozel", slug: "davet-2026" });
    checkEqual(custom.json.slug, "davet-2026", "Özel slug korunuyor");
    const duplicate = await client.create({ url: TARGET_URL, slug: "davet-2026" });
    checkEqual(duplicate.status, 409, "Kullanılan slug 409 ile reddedildi");
    checkEqual(duplicate.json.error, "slug_taken", "Hata kodu slug_taken");

    const missing = await client.send("/bilinmeyen-slug");
    checkEqual(missing.status, 404, "Bilinmeyen slug 404 döndü");
    check(missing.text.includes("Bağlantı bulunamadı"), "404 sayfası Türkçe");
    checkEqual((await client.send("/bilinmeyen-slug+")).status, 404, "Bilinmeyen istatistik 404");
    checkEqual((await client.send("/%E0%A4%A")).status, 404, "Bozuk yol kodlaması 404");

    const unsafeUrls = ["javascript:alert(1)", "https://a:b@example.com/", ...OWN_URLS];
    for (const url of unsafeUrls) {
      repository.seed("bozuk", url, new Date());
      const response = await client.send("/bozuk");
      checkEqual(response.status, 404, "Güvensiz kayıtlı hedefe yönlendirilmedi");
      checkEqual(response.headers.location, undefined, "Location gönderilmedi");
      checkEqual(repository.links.get("bozuk")?.clicks, 0, "Güvensiz hedef sayılmadı");
    }
    repository.seed("bozuk", "javascript:alert(1)", new Date());
    check(
      !(await client.send("/bozuk+")).text.includes('href="javascript:'),
      "İstatistik sayfası güvensiz hedefi bağlantı yapmıyor",
    );
  });
}

async function testValidation(): Promise<void> {
  console.log("\nDoğrulama");
  await withApp({ indexable: true }, async ({ client, repository, limiter }) => {
    const rejectedUrls = [
      "javascript:alert(1)",
      "data:text/html,merhaba",
      ...OWN_URLS,
    ];
    for (const url of rejectedUrls) {
      const response = await client.create({ url });
      checkEqual(response.status, 400, `${url} 400 ile reddedildi`);
      checkEqual(response.json.error, "invalid_url", "Hata kodu invalid_url");
    }

    const foreignUrls = [
      "https://link-shortener-a1b2c3-baska-projects.vercel.app/abc",
      "https://link-shortener-murex-eta.vercel.app.example.com/abc",
    ];
    for (const url of foreignUrls) {
      checkEqual((await client.create({ url })).status, 201, `${url} kabul edildi`);
    }
    const insertsBefore = repository.insertCalls;

    const reserved = ["api", "HEALTHZ", "_vercel", "Favicon", "robots"];
    for (const slug of [...reserved, "ab"]) {
      const response = await client.create({ url: TARGET_URL, slug });
      checkEqual(response.status, 400, `"${slug}" kısa adı reddedildi`);
      checkEqual(response.json.error, "invalid_slug", "Hata kodu invalid_slug");
    }
    check(!isReservedSlug(generateSlug()), "Üretilen slug ayrılmış değil");

    const malformed = await client.create("{bozuk");
    checkEqual(malformed.status, 400, "Bozuk JSON 400 döndü");
    checkEqual(malformed.json.error, "invalid_json", "Hata kodu invalid_json");
    checkEqual((await client.create("[]")).json.error, "invalid_body", "Dizi gövde reddedildi");

    const oversized = JSON.stringify({ url: `https://example.com/${"a".repeat(17_000)}` });
    const callsBefore = limiter.calls;
    const declared = await client.create(oversized, {
      "content-length": String(Buffer.byteLength(oversized)),
    });
    checkEqual(declared.status, 413, "Bildirilen büyük gövde 413 döndü");
    checkEqual(limiter.calls, callsBefore, "Bildirilen büyük gövde limiter'a ulaşmadı");
    const chunked = await client.create(oversized, { "transfer-encoding": "chunked" });
    checkEqual(chunked.status, 413, "Boyutu bildirilmeyen büyük gövde 413 döndü");
    checkEqual(chunked.json.error, "payload_too_large", "Hata kodu payload_too_large");

    const wrongType = await client.create("url=x", { "content-type": "text/plain" });
    checkEqual(wrongType.status, 415, "JSON olmayan içerik 415 döndü");
    const wrongMethod = await client.send("/api/links", { method: "DELETE" });
    checkEqual(wrongMethod.status, 405, "Desteklenmeyen metot 405 döndü");
    checkEqual(wrongMethod.headers.allow, "GET, HEAD, POST", "405 Allow HEAD içeriyor");
    checkEqual(repository.insertCalls, insertsBefore, "Reddedilen isteklerin hiçbiri kayıt eklemedi");
  });
}

async function testLimiterAndOutages(): Promise<void> {
  console.log("\nHız sınırı ve kesintiler");
  await withApp({ indexable: true }, async ({ client, repository, limiter, setClientIp }) => {
    repository.seed("canli", TARGET_URL, new Date());

    limiter.mode = "deny";
    const denied = await client.create({ url: TARGET_URL });
    checkEqual(denied.status, 429, "Sınır aşımı 429 döndü");
    checkEqual(denied.headers["retry-after"], "7", "429 Retry-After içeriyor");

    const logs = await captureLogs(async () => {
      limiter.mode = "down";
      const outage = await client.create({ url: TARGET_URL });
      checkEqual(outage.status, 503, "Limiter kesintisi 503 döndü");
      checkEqual(outage.json.error, "rate_limit_unavailable", "Kod rate_limit_unavailable");
      checkEqual(outage.headers["retry-after"], "5", "503 Retry-After: 5 içeriyor");

      const callsBefore = limiter.calls;
      checkEqual((await client.send("/canli")).status, 302, "Kesintide yönlendirme çalışıyor");
      checkEqual((await client.send("/canli+")).status, 200, "Kesintide istatistik çalışıyor");
      checkEqual((await client.list()).status, 200, "Kesintide liste çalışıyor");
      checkEqual(limiter.calls, callsBefore, "Okuma yolları limiter'ı çağırmıyor");

      limiter.mode = "allow";
      setClientIp(null);
      checkEqual((await client.create({ url: TARGET_URL })).status, 503, "IP yoksa 503 döndü");
      checkEqual(limiter.calls, callsBefore, "IP yoksa limiter çağrılmıyor");
      setClientIp("203.0.113.7");
      checkEqual(repository.insertCalls, 0, "Engellenen isteklerin hiçbiri kayıt eklemedi");

      checkEqual((await client.send("/healthz")).text, '{"status":"ok"}', "healthz ok");
      repository.down = true;
      for (const path of ["/canli", "/canli+", "/yok-boyle"]) {
        const response = await client.send(path);
        checkEqual(response.status, 503, `Veritabanı yokken ${path} 503 döndü`);
        check(response.text.includes("kullanılamıyor"), "503 sayfası Türkçe");
        checkEqual(response.headers.location, undefined, "503 yanıtında Location yok");
      }
      const replies = [
        await client.send("/healthz"),
        await client.send("/healthz/"),
        await client.list(),
        await client.create({ url: TARGET_URL }),
      ];
      for (const response of replies) {
        checkEqual(response.status, 503, "Veritabanı yokken JSON uç noktası 503 döndü");
        checkEqual(response.json.error, "service_unavailable", "503 yanıtı JSON");
        check(!response.text.includes("db-secret"), "503 yanıtı ayrıntı sızdırmıyor");
      }
      repository.down = false;
      checkEqual((await client.send("/yok-boyle")).status, 404, "Veritabanı dönünce 404");
    });

    check(logs.includes("ECONNREFUSED"), "Log hata kodunu içeriyor");
    check(logs.includes('"route":"redirect"'), "Log yol etiketini içeriyor");
    for (const secret of ["secret", "example.com", "203.0.113.7", ADMIN_TOKEN, "canli"]) {
      check(!logs.includes(secret), "Log gizli veya kişisel veri içermiyor");
    }
  });
}

async function testDelete(): Promise<void> {
  console.log("\nSilme");
  await withApp({ indexable: true }, async ({ client, repository, limiter }) => {
    const remove = (path: string, key?: string): Promise<Reply> =>
      client.send(`/api/links/${path}`, {
        method: "DELETE",
        headers: key === undefined ? {} : { "x-delete-key": key },
      });

    repository.seed("eski-link", TARGET_URL, new Date());
    const created = await client.create({ url: TARGET_URL, slug: "silinecek" });
    const other = await client.create({ url: TARGET_URL, slug: "kalacak" });
    const key = String(created.json.deleteKey);
    const otherKey = String(other.json.deleteKey);
    const keyHash = createHash("sha256").update(key).digest("hex");
    check(/^[A-Za-z0-9_-]{43}$/.test(key), "Anahtar 32 baytlık base64url");
    check(key !== otherKey, "Her bağlantının anahtarı farklı");
    checkEqual(repository.deleteKeyHashes.get("silinecek"), keyHash, "Yalnızca SHA-256 özeti saklanıyor");

    const limiterCalls = limiter.calls;
    let reference = "";
    const logs = await captureLogs(async () => {
      const refused: Array<[string, Reply]> = [
        ["Yanlış anahtar", await remove("silinecek", otherKey)],
        ["Eksik anahtar", await remove("silinecek")],
        ["Bozuk anahtar", await remove("silinecek", "kisa")],
        ["Özetin kendisi", await remove("silinecek", keyHash)],
        ["Sorgudaki anahtar", await remove(`silinecek?deleteKey=${key}&x-delete-key=${key}`)],
        ["Bilinmeyen kısa ad", await remove("yok-boyle", key)],
        ["Geçersiz kısa ad", await remove("a", key)],
        ["Özeti olmayan bağlantı", await remove("eski-link", key)],
      ];
      reference = refused[0]?.[1].text ?? "";
      for (const [label, reply] of refused) {
        checkEqual(reply.status, 404, `${label} 404 döndü`);
        checkEqual(reply.json.error, "not_found", `${label} kodu not_found`);
        checkEqual(reply.text, reference, `${label} gövdesi diğerleriyle aynı`);
      }
      checkEqual(repository.links.size, 3, "Reddedilen isteklerin hiçbiri silmedi");

      for (const method of ["GET", "POST", "PUT", "PATCH", "OPTIONS"]) {
        const reply = await client.send("/api/links/silinecek", {
          method,
          headers: { "x-delete-key": key },
        });
        checkEqual(reply.status, 405, `${method} 405 döndü`);
        checkEqual(reply.headers.allow, "DELETE", `${method} 405 Allow: DELETE`);
        checkEqual(reply.headers["access-control-allow-origin"], undefined, `${method} CORS yok`);
      }

      repository.down = true;
      const outage = await remove("silinecek", key);
      checkEqual(outage.status, 503, "Veritabanı yokken silme 503 döndü");
      checkEqual(outage.json.error, "service_unavailable", "Silme 503 yanıtı JSON");
      check(!outage.text.includes("db-secret"), "Silme 503 yanıtı ayrıntı sızdırmıyor");
      repository.down = false;

      const list = await client.list();
      const stats = await client.send("/silinecek+");
      checkEqual(stats.status, 200, "Silmeden önce istatistik 200");
      for (const secret of [key, keyHash, "deleteKey"]) {
        check(!list.text.includes(secret), "Yönetim listesi anahtar veya özet içermiyor");
        check(!stats.text.includes(secret), "İstatistik sayfası anahtar veya özet içermiyor");
      }

      const deleted = await remove("silinecek", key);
      checkEqual(deleted.status, 204, "Doğru anahtar 204 döndü");
      checkEqual(deleted.text, "", "204 gövdesi boş");
      checkEqual((await client.send("/silinecek")).status, 404, "Silinen bağlantı 404");
      checkEqual((await client.send("/silinecek+")).status, 404, "Silinen istatistik 404");
      const again = await remove("silinecek", key);
      checkEqual(again.status, 404, "İkinci silme 404 döndü");
      checkEqual(again.text, reference, "İkinci silme gövdesi aynı");
      checkEqual((await client.send("/kalacak")).status, 302, "Diğer bağlantı çalışıyor");
      checkEqual(limiter.calls, limiterCalls, "Silme limiter'ı çağırmıyor");

      const reused = await client.create({ url: TARGET_URL, slug: "silinecek" });
      checkEqual(reused.status, 201, "Silinen kısa ad yeniden kullanılabiliyor");
      checkEqual((await remove("silinecek", key)).status, 404, "Eski anahtar yeni bağlantıyı silemiyor");
    });

    check(logs.includes('"route":"delete"'), "Log silme yol etiketini içeriyor");
    for (const secret of [key, otherKey, keyHash, "silinecek", "db-secret"]) {
      check(!logs.includes(secret), "Silme logu anahtar, özet veya kısa ad içermiyor");
    }
  });
}

async function testReusedSlugDuringRedirect(): Promise<void> {
  console.log("\nYönlendirme sırasında silinip yeniden oluşturma");
  await withApp({ indexable: true }, async ({ client, repository }) => {
    const oldUrl = "https://example.com/eski-hedef";
    const newUrl = "https://example.com/yeni-hedef";
    repository.seed("yarisan", oldUrl, new Date());

    const readLink = repository.getLink.bind(repository);
    let replaced = false;
    repository.getLink = async (slug) => {
      const link = await readLink(slug);
      if (!replaced) {
        replaced = true;
        repository.links.delete(slug);
        repository.seed(slug, newUrl, new Date());
      }
      return link;
    };

    const raced = await client.send("/yarisan");
    check(replaced, "Bağlantı okuma ile sayma arasında değişti");
    checkEqual(raced.status, 404, "Değişen bağlantı 404 döndü");
    checkEqual(raced.headers.location, undefined, "Eski adres Location olarak gönderilmedi");
    check(!raced.text.includes("eski-hedef"), "Eski adres gövdede yok");
    checkEqual(raced.text, (await client.send("/yok-boyle")).text, "Yanıt eksik bağlantıyla aynı");
    checkEqual(repository.links.get("yarisan")?.clicks, 0, "Yeni bağlantının sayacı artmadı");
    checkEqual(repository.daily.has("yarisan"), false, "Yeni bağlantıya günlük tıklama yazılmadı");

    const next = await client.send("/yarisan");
    checkEqual(next.headers.location, newUrl, "Sonraki istek yeni adrese gidiyor");
    checkEqual(repository.links.get("yarisan")?.clicks, 1, "Sonraki istek sayıldı");
  });
}

async function testAdminList(): Promise<void> {
  console.log("\nYönetim listesi");
  await withApp({ indexable: true }, async ({ client, repository }) => {
    const sameInstant = new Date("2026-01-02T03:04:05.678Z");
    for (const slug of ["ccc", "aaa", "eee", "bbb", "ddd"]) {
      repository.seed(slug, TARGET_URL, sameInstant);
    }

    const rejected = [
      await client.send("/api/links"),
      await client.send(`/api/links?token=${ADMIN_TOKEN}`),
      await client.send("/api/links", { headers: { authorization: "Bearer yanlis" } }),
      await client.send("/api/links", { headers: { authorization: ADMIN_TOKEN } }),
    ];
    for (const response of rejected) {
      checkEqual(response.status, 401, "Bearer belirteci olmadan 401 döndü");
      checkEqual(response.headers["www-authenticate"], "Bearer", "WWW-Authenticate: Bearer");
    }

    const seen: string[] = [];
    let cursor: string | null = null;
    let pages = 0;
    do {
      const query: string = cursor ? `?limit=2&cursor=${encodeURIComponent(cursor)}` : "?limit=2";
      const response = await client.list(query);
      checkEqual(response.status, 200, `Sayfa ${pages + 1} 200 döndü`);
      const links = response.json.links as Array<Record<string, unknown>>;
      if (pages === 0) {
        checkEqual(
          Object.keys(links[0] ?? {}).join(),
          "slug,url,clicks,createdAt,lastClickedAt",
          "Liste alanları korunuyor",
        );
      }
      seen.push(...links.map((link) => String(link.slug)));
      cursor = response.json.nextCursor as string | null;
      pages += 1;
    } while (cursor !== null && pages < 10);
    checkEqual(seen.join(), "aaa,bbb,ccc,ddd,eee", "Sayfalama atlamadan ve tekrarsız ilerliyor");
    checkEqual(pages, 3, "Üç sayfa döndü");

    for (const query of ["?limit=0", "?limit=101", "?limit=x", "?cursor=bozuk", "?cursor="]) {
      checkEqual((await client.list(query)).status, 400, `${query} 400 döndü`);
    }

    for (let index = 0; index < 55; index += 1) {
      repository.seed(`toplu-${index}`, TARGET_URL, sameInstant);
    }
    const defaults = await client.list();
    checkEqual((defaults.json.links as unknown[]).length, 50, "Varsayılan sayfa boyutu 50");
  });
}

function inlineHashes(html: string, tag: "style" | "script"): string[] {
  return [...html.matchAll(new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`, "g"))].map(
    (match) => `'sha256-${createHash("sha256").update(match[1] ?? "").digest("base64")}'`,
  );
}

async function testHeaders(): Promise<void> {
  console.log("\nBaşlıklar");
  await withApp({ indexable: true }, async ({ client, repository }) => {
    repository.seed("baslik", TARGET_URL, new Date());
    const landing = await client.send("/");
    checkEqual(landing.headers["x-robots-tag"], undefined, "Ana sayfa dizine eklenebilir");
    checkEqual(inlineHashes(landing.text, "script").length, 1, "Ana sayfada tek betik var");
    check(!/<input[^>]*\sname=/.test(landing.text), "Form alanları sorgu dizesine yazılamaz");
    check(
      /<button id="submit"[^>]*\sdisabled>/.test(landing.text),
      "Gönder düğmesi betik yüklenene kadar kapalı",
    );

    for (const path of ["/", "/baslik+", "/yok-boyle"]) {
      const { headers, text } = await client.send(path);
      const policy = String(headers["content-security-policy"]);
      check(!policy.includes("unsafe-inline"), `${path} CSP unsafe-inline içermiyor`);
      const hashes = [...inlineHashes(text, "style"), ...inlineHashes(text, "script")];
      check(
        hashes.length > 0 && hashes.every((hash) => policy.includes(hash)),
        `${path} CSP özetleri satır içi bloklarla eşleşiyor`,
      );
      check(!/\sstyle=|\son\w+=/.test(text), `${path} satır içi stil veya olay özniteliği yok`);
    }

    for (const path of ["/baslik", "/baslik+", "/yok-boyle", "/api/links", "/api/yok"]) {
      const { headers } = await client.send(path);
      checkEqual(headers["x-robots-tag"], "noindex, nofollow", `${path} noindex`);
      checkEqual(headers["cache-control"], "no-store", `${path} no-store`);
      checkEqual(headers["x-content-type-options"], "nosniff", `${path} nosniff`);
      checkEqual(headers["referrer-policy"], "no-referrer", `${path} no-referrer`);
      checkEqual(headers["x-frame-options"], "DENY", `${path} DENY`);
    }
    checkEqual((await client.send("/robots.txt")).status, 200, "robots.txt 200 döndü");
  });

  await withApp({ indexable: false }, async ({ client }) => {
    const landing = await client.send("/");
    checkEqual(landing.headers["x-robots-tag"], "noindex, nofollow", "Önizleme noindex");
    check(
      (await client.send("/robots.txt")).text.includes("Disallow: /\n"),
      "Önizleme robots.txt her şeyi kapatıyor",
    );
  });
}

function testConfig(): void {
  console.log("\nYapılandırma");
  const valid = {
    NODE_ENV: "production",
    BASE_URL: "https://fagc26.org/",
    DATABASE_URL: "postgres://localhost/test",
    ADMIN_TOKEN: "x".repeat(24),
  };
  const refuses = (env: NodeJS.ProcessEnv): boolean => {
    try {
      resolveConfig(env);
      return false;
    } catch {
      return true;
    }
  };

  checkEqual(resolveConfig(valid).baseUrl, "https://fagc26.org", "BASE_URL kök adrese indirgendi");
  check(refuses({ ...valid, ADMIN_TOKEN: "dev-token" }), "Üretimde dev-token reddedildi");
  check(
    refuses({ ...valid, ADMIN_TOKEN: "replace-with-a-long-random-token" }),
    "Üretimde eski örnek belirteç reddedildi",
  );
  check(refuses({ ...valid, ADMIN_TOKEN: "x".repeat(23) }), "Üretimde kısa belirteç reddedildi");
  for (const key of ["ADMIN_TOKEN", "BASE_URL", "DATABASE_URL"]) {
    check(refuses({ ...valid, [key]: undefined }), `Üretimde eksik ${key} reddedildi`);
    check(
      refuses({ ...valid, NODE_ENV: undefined, VERCEL: "1", [key]: undefined }),
      `Vercel'de eksik ${key} reddedildi`,
    );
  }

  const vercel = { ...valid, VERCEL: "1", BASE_URL: undefined, VERCEL_URL: "kisa-abc.vercel.app" };
  const preview = resolveConfig({ ...vercel, VERCEL_ENV: "preview" });
  checkEqual(preview.baseUrl, "https://kisa-abc.vercel.app", "Önizleme VERCEL_URL kullanıyor");
  checkEqual(preview.indexable, false, "Önizleme dizine eklenmiyor");
  checkEqual(preview.namespace, "preview", "Önizleme ad alanı ayrı");
  checkEqual(preview.ownHosts.join(), "kisa-abc.vercel.app", "ownHosts Vercel'den geliyor");
  check(refuses({ ...vercel, VERCEL_ENV: "production" }), "Vercel üretimi BASE_URL istiyor");
  checkEqual(resolveConfig({}).namespace, "local", "Yerel ad alanı local");
  checkEqual(resolveConfig({}).host, "127.0.0.1", "Yerel sunucu yalnızca 127.0.0.1 dinliyor");
  checkEqual(resolveConfig({ HOST: "0.0.0.0" }).host, "0.0.0.0", "HOST açıkça ayarlanabiliyor");
  checkEqual(
    resolveConfig({ OWN_HOSTS: " a.example, b.example ,," }).ownHosts.join(),
    "a.example,b.example",
    "OWN_HOSTS virgülle ayrılıyor",
  );
  check(refuses({ OWN_HOSTS: "https://a.example" }), "OWN_HOSTS içinde URL reddedildi");
}

function testClientIp(): void {
  console.log("\nİstemci adresi");
  const resolve = (isVercel: boolean, headers: Record<string, string>) =>
    createClientIpResolver({ isVercel })({
      headers,
      socket: { remoteAddress: "::ffff:192.0.2.1" },
    } as unknown as Request);

  const trusted = "x-vercel-forwarded-for";
  checkEqual(resolve(true, { [trusted]: "198.51.100.4" }), "198.51.100.4", "Vercel başlığı okundu");
  checkEqual(resolve(true, { "x-forwarded-for": "198.51.100.4" }), null, "Diğer başlık yok sayıldı");
  checkEqual(resolve(true, { [trusted]: "198.51.100.4, 10.0.0.1" }), null, "Adres listesi reddedildi");
  checkEqual(resolve(false, { [trusted]: "198.51.100.4" }), "192.0.2.1", "Yerelde soket kullanılıyor");
  checkEqual(canonicalizeIp("::ffff:c000:201"), "192.0.2.1", "Eşlenmiş IPv6, IPv4 oldu");
  checkEqual(
    canonicalizeIp("2001:DB8:1:2:3:4:5:6"),
    canonicalizeIp("2001:db8:1:2::9"),
    "Aynı /64 tek kovada",
  );
  check(
    canonicalizeIp("2001:db8:1:2::9") !== canonicalizeIp("2001:db8:1:3::9"),
    "Farklı /64 ayrı kovada",
  );
  checkEqual(canonicalizeIp("abc"), null, "Geçersiz adres reddedildi");
}

/** Runs the real SDK against a stubbed fetch, so nothing leaves the process. */
async function testUpstashLimiter(): Promise<void> {
  console.log("\nUpstash limiter");
  const ip = "203.0.113.7";
  // The SDK uses cached scripts (EVALSHA) only on Upstash hostnames; fetch is stubbed below.
  const url = "https://smoke-test.upstash.io";
  const build = (token: string | undefined = "token") =>
    createUpstashLimiter({ url, token, ipKey: "key", namespace: "test" });
  const rejects = async (limiter: CreateLimiter): Promise<boolean> =>
    limiter.check(ip).then(
      () => false,
      () => true,
    );

  const unconfigured = createUpstashLimiter({
    url: undefined,
    token: undefined,
    ipKey: undefined,
    namespace: "test",
  });
  check(await rejects(unconfigured), "Yapılandırılmamış limiter reddediyor");

  const originalFetch = globalThis.fetch;
  const requests: string[] = [];
  const stub = (respond: (body: string) => unknown): void => {
    requests.length = 0;
    globalThis.fetch = async (_input, init) => {
      const body = String(init?.body);
      requests.push(body);
      return Response.json(await respond(body));
    };
  };

  try {
    const burstAllowed = () => ({ result: [4, Date.now() + 2000, 5] });

    stub((body) => (body.includes(":burst:") ? burstAllowed() : { result: [1, 40] }));
    checkEqual((await build().check(ip)).allowed, true, "İki sınır da geçince izin verildi");
    checkEqual(requests.length, 2, "Her iki sınır da kontrol edildi");
    check(
      requests[0]?.includes("kisa:test:create:ip:burst:") === true &&
        requests[1]?.includes("kisa:test:create:ip:sustained:") === true,
      "Anahtar önekleri doğru",
    );
    check(!requests.join().includes(ip), "Ham IP Redis'e gönderilmiyor");

    stub(() => ({ result: [-1, Date.now() + 1500, 5] }));
    const burstDenied = await build().check(ip);
    check(
      !burstDenied.allowed && burstDenied.retryAfterSeconds === 2,
      "Kısa süreli sınır Retry-After ile reddetti",
    );
    checkEqual(requests.length, 1, "Reddedilen istek uzun süreli hakkı tüketmiyor");

    stub((body) => (body.includes(":burst:") ? burstAllowed() : { result: [41, 40] }));
    const sustainedDenied = await build().check(ip);
    check(
      !sustainedDenied.allowed &&
        sustainedDenied.retryAfterSeconds >= 1 &&
        sustainedDenied.retryAfterSeconds <= 600,
      "Uzun süreli sınır reddetti",
    );

    stub(() => ({ result: [] }));
    check(await rejects(build()), "Bozuk Redis yanıtı reddedildi");

    // The SDK would read a null counter as 0 and let the request through.
    stub(() => ({ result: [null, Date.now() + 2000, 5] }));
    check(await rejects(build()), "Kısa süreli sınırda null sayaç reddedildi");
    stub((body) => (body.includes(":burst:") ? burstAllowed() : { result: [null, 40] }));
    check(await rejects(build()), "Uzun süreli sınırda null sayaç reddedildi");
    checkEqual(requests.length, 2, "null sayaç uzun süreli sınırdan geldi");

    for (const reply of [[-1, 40], [0, 40], [1, 9999]]) {
      stub((body) => (body.includes(":burst:") ? burstAllowed() : { result: reply }));
      check(await rejects(build()), `İmkânsız uzun süreli yanıt reddedildi: ${reply}`);
    }
    for (const reply of [[5, Date.now() + 2000, 5], [-2, Date.now() + 2000, 5], [4, 0, 5]]) {
      stub(() => ({ result: reply }));
      check(await rejects(build()), `İmkânsız kısa süreli yanıt reddedildi: ${reply}`);
    }

    // An uncached script falls back from EVALSHA to EVAL; both replies are checked.
    const uncached = (result: unknown[]) => (body: string) => {
      if (body.toLowerCase().includes("evalsha")) return { error: "NOSCRIPT No matching script" };
      return body.includes(":burst:") ? burstAllowed() : { result };
    };
    stub(uncached([1, 40]));
    checkEqual((await build().check(ip)).allowed, true, "NOSCRIPT sonrası EVAL çalıştı");
    checkEqual(requests.length, 4, "EVALSHA ve EVAL her sınır için denendi");
    stub(uncached([-1, 40]));
    check(await rejects(build()), "EVAL yanıtı da doğrulanıyor");

    // Plausible values, but as strings: only the type gives them away.
    const burstStrings = () => ({ result: ["4", String(Date.now() + 2000), "5"] });
    stub(burstStrings);
    check(await rejects(build()), "EVALSHA: kısa süreli sınırda sayı dizeleri reddedildi");
    checkEqual(requests.length, 1, "Ret ilk EVALSHA yanıtından geldi");
    for (const reply of [["1", "40"], ["1", 40], [1, "40"]]) {
      const label = JSON.stringify(reply);
      stub((body) => (body.includes(":burst:") ? burstAllowed() : { result: reply }));
      check(await rejects(build()), `EVALSHA: uzun süreli sınırda ${label} reddedildi`);
      checkEqual(requests.length, 2, "Ret uzun süreli EVALSHA yanıtından geldi");
      stub(uncached(reply));
      check(await rejects(build()), `EVAL: uzun süreli sınırda ${label} reddedildi`);
      checkEqual(requests.length, 4, "Ret uzun süreli EVAL yanıtından geldi");
    }
    stub((body) =>
      body.toLowerCase().includes("evalsha")
        ? { error: "NOSCRIPT No matching script" }
        : burstStrings(),
    );
    check(await rejects(build()), "EVAL: kısa süreli sınırda sayı dizeleri reddedildi");
    checkEqual(requests.length, 2, "Ret kısa süreli EVAL yanıtından geldi");

    stub(() => {
      throw new TypeError("fetch failed");
    });
    check(await rejects(build()), "Redis bağlantı hatası reddedildi");
    checkEqual(requests.length, 1, "Bağlantı hatası yeniden denenmiyor");

    stub(async (body) => {
      if (!body.includes(":burst:")) return { result: [1, 40] };
      await new Promise((resolve) => setTimeout(resolve, 900));
      return burstAllowed();
    });
    checkEqual((await build().check(ip)).allowed, true, "Yavaş ilk bağlantı engellenmiyor");

    stub(() => new Promise(() => {}));
    const startedAt = Date.now();
    check(await rejects(build()), "Zaman aşımı izin yerine hata sayıldı");
    const elapsed = Date.now() - startedAt;
    check(elapsed >= 1400 && elapsed < 2500, "Zaman aşımı yaklaşık 1500 ms sürdü");
    checkEqual(requests.length, 1, "Zaman aşımından sonra ikinci sınır denenmiyor");
  } finally {
    globalThis.fetch = originalFetch;
  }
}

async function main(): Promise<void> {
  testConfig();
  testClientIp();
  await testUpstashLimiter();
  await testCreateAndRedirect();
  await testValidation();
  await testLimiterAndOutages();
  await testDelete();
  await testReusedSlugDuringRedirect();
  await testAdminList();
  await testHeaders();
  console.log("\nSmoke test başarılı.");
}

main().catch((error: unknown) => {
  console.error("\nSmoke test başarısız:");
  console.error(error);
  process.exitCode = 1;
});
