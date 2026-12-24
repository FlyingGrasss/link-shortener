const MAX_URL_LENGTH = 2048;
const NO_HOSTS: ReadonlySet<string> = new Set();
/** The project's Vercel domain and its deployment, branch and team aliases. */
const PROJECT_HOST_PATTERN =
  /^link-shortener-(?:murex-eta|(?:(?:git-[a-z0-9-]+|[a-z0-9]{9})-)?flyinggrasss-projects)\.vercel\.app$/;

export type UrlValidation =
  | { ok: true; url: string }
  | { ok: false; message: string };

/** Hostnames that would make a short link point back at this service. */
export function buildOwnHosts(baseUrl: string, extraHosts: string[] = []): ReadonlySet<string> {
  const baseHost = normalizeHostname(new URL(baseUrl).hostname);
  const hosts = new Set([
    baseHost,
    baseHost.startsWith("www.") ? baseHost.slice(4) : `www.${baseHost}`,
  ]);

  for (const host of extraHosts) {
    // Parsing drops the port and lowercases the name.
    hosts.add(normalizeHostname(new URL(`http://${host}`).hostname));
  }
  return hosts;
}

export function validateTargetUrl(
  raw: unknown,
  ownHosts: ReadonlySet<string> = NO_HOSTS,
): UrlValidation {
  if (typeof raw !== "string") {
    return { ok: false, message: "Hedef bağlantı metin olarak gönderilmeli." };
  }

  const value = raw.trim();
  if (!value) {
    return { ok: false, message: "Hedef bağlantı gerekli." };
  }
  if (value.length > MAX_URL_LENGTH) {
    return tooLong();
  }

  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    return { ok: false, message: "Geçerli bir bağlantı adresi girin." };
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return { ok: false, message: "Yalnızca http:// veya https:// adresleri kabul edilir." };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, message: "Bağlantı adresi kullanıcı adı veya parola içeremez." };
  }
  if (isOwnHost(parsed.hostname, ownHosts)) {
    return { ok: false, message: "Bu sitenin kendi adresleri kısaltılamaz." };
  }
  // Percent-encoding can make the stored form longer than the input.
  if (parsed.href.length > MAX_URL_LENGTH) {
    return tooLong();
  }

  return { ok: true, url: parsed.href };
}

/** Defense in depth for rows that may have been altered outside the API. */
export function isSafeRedirectUrl(
  value: string,
  ownHosts: ReadonlySet<string> = NO_HOSTS,
): boolean {
  try {
    const parsed = new URL(value);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
    if (parsed.username || parsed.password) return false;
    return !isOwnHost(parsed.hostname, ownHosts);
  } catch {
    return false;
  }
}

function isOwnHost(hostname: string, ownHosts: ReadonlySet<string>): boolean {
  const host = normalizeHostname(hostname);
  return ownHosts.has(host) || PROJECT_HOST_PATTERN.test(host);
}

function normalizeHostname(hostname: string): string {
  return hostname.toLowerCase().replace(/\.+$/, "");
}

function tooLong(): UrlValidation {
  return { ok: false, message: `Hedef bağlantı en fazla ${MAX_URL_LENGTH} karakter olabilir.` };
}
